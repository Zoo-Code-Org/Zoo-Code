import { randomUUID } from "node:crypto"
import { lstatSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import type { Event, SecretStorage, SecretStorageChangeEvent } from "vscode"
import { z } from "zod"

import { withFileLock } from "../../utils/fileLock"
import { getErrorCode } from "../../utils/errorCode"
import { recoverMissingJsonFile } from "../../utils/jsonFileRecovery"
import { safeWriteJson } from "../../utils/safeWriteJson"
import { readProviderCatalog, type ProviderCatalog, type ProviderCatalogRead } from "./providerCatalog"

const revisionSchema = z
	.object({ catalogKey: z.string().min(1), revision: z.string().uuid(), initializing: z.literal(true).optional() })
	.strict()
type Reservation = z.infer<typeof revisionSchema>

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
	private snapshot?: Extract<ProviderCatalogRead, { kind: "loaded" }>
	private snapshotVersion = 0

	constructor(
		domainDirectory: string,
		private readonly secrets: Pick<SecretStorage, "get" | "store">,
		private readonly secretKey: string,
	) {
		this.reservationPath = join(domainDirectory, "revision.json")
		this.lockPath = join(domainDirectory, "mutation")
	}

	private replaceSnapshot(snapshot?: Extract<ProviderCatalogRead, { kind: "loaded" }>) {
		this.snapshotVersion++
		this.snapshot = snapshot ? structuredClone(snapshot) : undefined
	}

	getSnapshot() {
		return this.snapshot ? structuredClone(this.snapshot) : undefined
	}

	watch(onDidChange: Event<SecretStorageChangeEvent>) {
		return onDidChange((event) => {
			if (event.key !== this.secretKey) return
			this.replaceSnapshot()
			void this.read().catch(() => {
				// Keep the synchronous API projection empty until a verified read succeeds.
			})
		})
	}

	private async reservation(): Promise<Reservation> {
		const content = await readFile(this.reservationPath, "utf8").catch(async (error: unknown) => {
			if (getErrorCode(error) !== "ENOENT") throw error
			await recoverMissingJsonFile(this.reservationPath, { waitForStaleLock: false })
			return readFile(this.reservationPath, "utf8")
		})
		const raw: unknown = JSON.parse(content)
		const reservation = revisionSchema.parse(raw)
		if (reservation.catalogKey !== this.secretKey) throw new ProviderCatalogConflict()
		return reservation
	}

	private async readAt(revision: string) {
		const result = readProviderCatalog(await this.secrets.get(this.secretKey))
		if (result.kind !== "loaded" || result.catalog.revision !== revision) {
			throw new ProviderCatalogConflict()
		}
		return result
	}

	async read() {
		const version = this.snapshotVersion
		try {
			const reservation = await this.reservation()
			if (reservation.initializing) throw new ProviderCatalogConflict()
			const result = await this.readAt(reservation.revision)
			if ((await this.reservation()).revision !== reservation.revision) throw new ProviderCatalogConflict()
			if (version === this.snapshotVersion) this.replaceSnapshot(result)
			return result
		} catch (error) {
			if (version === this.snapshotVersion) this.replaceSnapshot()
			throw error
		}
	}

	private async reserve(expectedRevision: string | null, reservation: Reservation) {
		// Compare and reserve under the metadata writer's own lock. A
		// compromised outer lock must not overwrite a newer reservation.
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
	}

	private async commit(
		expectedRevision: string | null,
		next: Omit<ProviderCatalog, "revision">,
		initializing = false,
	) {
		const revision = randomUUID()
		const raw = JSON.stringify({ ...next, revision })
		const result = readProviderCatalog(raw)
		if (result.kind !== "loaded") throw new Error("Invalid provider catalog update")

		const reservation = { catalogKey: this.secretKey, revision }
		this.replaceSnapshot()
		await this.reserve(expectedRevision, initializing ? { ...reservation, initializing: true } : reservation)
		await this.secrets.store(this.secretKey, raw)
		if (initializing) await this.reserve(revision, reservation)
		if ((await this.reservation()).revision !== revision) throw new ProviderCatalogConflict()
		this.replaceSnapshot(result)
		return result
	}

	/** Open an existing catalog, or prepare its first record under the writer lock. */
	open(prepare: () => ProviderCatalog | Promise<ProviderCatalog>) {
		return withFileLock(this.lockPath, async () => {
			const reservation = await this.reservation().catch((error: unknown) => {
				if (getErrorCode(error) !== "ENOENT") throw error
				return undefined
			})
			if (!reservation) return this.provisionNew(prepare)
			if (!reservation.initializing) return this.read()

			const pending = readProviderCatalog(await this.secrets.get(this.secretKey))
			if (pending.kind === "absent") {
				return this.commit(reservation.revision, await prepare(), true)
			}
			if (pending.kind !== "loaded" || pending.catalog.revision !== reservation.revision) {
				throw new ProviderCatalogConflict()
			}
			await this.reserve(reservation.revision, { catalogKey: this.secretKey, revision: reservation.revision })
			return this.read()
		})
	}

	/** Provision a new domain only after explicit migration or setup.
	 * A prior reservation or existing secret requires recovery instead. */
	provision(prepare: () => ProviderCatalog | Promise<ProviderCatalog>) {
		return withFileLock(this.lockPath, async () => {
			try {
				await this.reservation()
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
		return this.commit(null, await prepare(), true)
	}

	async update(expectedRevision: string, change: (catalog: ProviderCatalog) => ProviderCatalog) {
		return withFileLock(this.lockPath, async () => {
			const { revision, initializing } = await this.reservation()
			if (initializing || revision !== expectedRevision) throw new ProviderCatalogConflict()
			const { catalog } = await this.readAt(revision)
			return this.commit(revision, change(catalog))
		})
	}

	/** Call only after explicit confirmation to clear this catalog. This also
	 * handles a provisioned catalog whose previous secret write failed. */
	reset() {
		return withFileLock(this.lockPath, async () =>
			this.commit((await this.reservation()).revision, { version: 1, selectedId: null, profiles: {} }),
		)
	}
}
