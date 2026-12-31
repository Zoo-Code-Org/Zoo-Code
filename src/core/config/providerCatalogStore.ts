import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import type { SecretStorage } from "vscode"
import { z } from "zod"

import { withFileLock } from "../../utils/fileLock"
import { safeWriteJson } from "../../utils/safeWriteJson"
import { readProviderCatalog, type ProviderCatalog } from "./providerCatalog"

const revisionSchema = z.object({ revision: z.string().uuid() }).strict()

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
		const raw: unknown = JSON.parse(await readFile(this.reservationPath, "utf8"))
		return revisionSchema.parse(raw).revision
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

	async update(expectedRevision: string, change: (catalog: ProviderCatalog) => ProviderCatalog) {
		return withFileLock(this.lockPath, async () => {
			const revision = await this.revision()
			if (revision !== expectedRevision) throw new ProviderCatalogConflict()
			const current = await this.readAt(revision)
			const catalog = { ...change(current.catalog), revision: randomUUID() }
			const raw = JSON.stringify(catalog)
			const result = readProviderCatalog(raw)
			if (result.kind !== "loaded") throw new Error("Invalid provider catalog update")

			// Reserve first. A failed or ambiguous secret write cannot make an
			// older record eligible for a later mutation.
			await safeWriteJson(this.reservationPath, { revision: catalog.revision })
			await this.secrets.store(this.secretKey, raw)
			return result
		})
	}

	reset(expectedRevision: string) {
		return this.update(expectedRevision, (catalog) => {
			catalog.selectedId = null
			catalog.profiles = {}
			delete catalog.modeProfileIds
			delete catalog.cloudProfileIds
			return catalog
		})
	}
}
