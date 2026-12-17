import { withFileLock } from "../../utils/fileLock"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import { env, type ExtensionContext } from "vscode"
import { createHash } from "node:crypto"
import { z } from "zod"
import { safeWriteJson } from "../../utils/safeWriteJson"
import { recoverMissingJsonFile } from "../../utils/jsonFileRecovery"
import { getErrorCode } from "../../utils/errorCode"

/** All windows that share extension storage use the same lock before changing the active record. */
export async function withProviderSettingsLock<T>(context: ExtensionContext, operation: () => Promise<T>): Promise<T> {
	const directory = context.globalStorageUri.fsPath
	await fs.mkdir(directory, { recursive: true })
	return withFileLock(path.join(directory, "zoo-active-provider"), operation)
}

const revisionSchema = z.object({
	version: z.literal(1),
	namespace: z.string().uuid().optional(),
	revision: z.string().uuid(),
})
export type ProviderRevision = z.infer<typeof revisionSchema>
/** Remote hosts share client secrets; clients on one host need separate revision files. */
export function getProviderRevisionPath(context: ExtensionContext): string {
	const client = createHash("sha256").update(env.machineId).digest("hex").slice(0, 32)
	return path.join(context.globalStorageUri.fsPath, `zoo-active-provider.${client}.revision.json`)
}

/** Invalid content can be reset; a failed read must not discard a valid unknown domain. */
export class ProviderRevisionReadError extends Error {
	constructor(readonly reason: "unreadable" | "invalid") {
		super(
			reason === "invalid"
				? "Provider settings revision could not be read. Reload this window or reset settings."
				: "Provider settings revision could not be read. Check access to extension storage and reload this window.",
		)
		this.name = "ProviderRevisionReadError"
	}
}

/** Read a shared reservation directly; SecretStorage reads can lag in other windows. */
export async function readProviderRevision(context: ExtensionContext): Promise<ProviderRevision | undefined> {
	const file = getProviderRevisionPath(context)
	let raw: string
	try {
		try {
			raw = await fs.readFile(file, "utf8")
		} catch (error) {
			if (getErrorCode(error) !== "ENOENT") throw error
			await recoverMissingJsonFile(file)
			// A peer can commit after ENOENT and before the recovery scan.
			try {
				raw = await fs.readFile(file, "utf8")
			} catch (readError) {
				if (getErrorCode(readError) === "ENOENT") return undefined
				throw readError
			}
		}
	} catch {
		throw new ProviderRevisionReadError("unreadable")
	}
	try {
		return revisionSchema.parse(JSON.parse(raw))
	} catch {
		throw new ProviderRevisionReadError("invalid")
	}
}

/** Reserve before the encrypted store. Never roll a reservation back after a failed store. */
export async function reserveProviderRevision(
	context: ExtensionContext,
	revision: string,
	namespace: string,
): Promise<void> {
	await safeWriteJson(getProviderRevisionPath(context), { version: 1, namespace, revision })
}
