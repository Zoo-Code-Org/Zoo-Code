import { withFileLock, type FileLockOptions } from "../../utils/fileLock"
import * as fs from "node:fs/promises"
import { statSync } from "node:fs"
import * as path from "node:path"
import { env, type ExtensionContext } from "vscode"
import { createHash } from "node:crypto"
import { z } from "zod"
import { safeWriteJson } from "../../utils/safeWriteJson"
import { recoverMissingJsonFile } from "../../utils/jsonFileRecovery"
import { getErrorCode } from "../../utils/errorCode"

/** All windows that share extension storage use the same lock before changing the active record. */
export async function withProviderSettingsLock<T>(
	context: ExtensionContext,
	operation: () => Promise<T>,
	options?: FileLockOptions,
): Promise<T> {
	const directory = context.globalStorageUri.fsPath
	await fs.mkdir(directory, { recursive: true })
	return withFileLock(path.join(directory, "zoo-active-provider"), operation, options)
}

/** Supporting writes and reset cleanup share this fence, separate from the active-record commit. */
export async function withProviderOperationLock<T>(
	context: ExtensionContext,
	operation: () => Promise<T>,
	options?: FileLockOptions,
): Promise<T> {
	const directory = context.globalStorageUri.fsPath
	await fs.mkdir(directory, { recursive: true })
	return withFileLock(path.join(directory, "zoo-provider-operations"), operation, options)
}

const revisionSchema = z.object({
	version: z.literal(1),
	namespace: z.string().uuid().optional(),
	revision: z.string().uuid(),
})
const namespaceSchema = z
	.object({
		version: z.literal(1),
		namespaces: z.record(z.string().regex(/^[a-f0-9]{32}$/), z.string().uuid()),
	})
	.refine(({ namespaces }) => new Set(Object.values(namespaces)).size === Object.keys(namespaces).length)
// An existing domain without a reservation is unavailable, rather than a fresh installation.
export type ProviderRevision = z.infer<typeof revisionSchema> | { version: 1; namespace?: string; revision?: undefined }
function providerClientId(): string {
	return createHash("sha256").update(env.machineId).digest("hex").slice(0, 32)
}

export function getProviderNamespacePath(context: ExtensionContext): string {
	return path.join(context.globalStorageUri.fsPath, "zoo-active-provider.namespaces.json")
}
/** Remote hosts share client secrets; clients on one host need separate revision files. */
export function getProviderRevisionPath(context: ExtensionContext): string {
	const client = providerClientId()
	return path.join(context.globalStorageUri.fsPath, `zoo-active-provider.${client}.revision.json`)
}

/** Invalid content can be reset; a failed read must not discard a valid unknown domain. */
export class ProviderRevisionReadError extends Error {
	constructor(
		readonly reason: "unreadable" | "invalid",
		readonly source: "revision" | "namespace" = "revision",
		readonly namespace?: string,
	) {
		super(
			reason === "invalid"
				? "Provider settings revision could not be read. Reload this window or reset settings."
				: "Provider settings revision could not be read. Check access to extension storage and reload this window.",
		)
		this.name = "ProviderRevisionReadError"
	}
}

/** Read a shared reservation directly; SecretStorage reads can lag in other windows. */
async function readMetadataFile(file: string, source: "revision" | "namespace"): Promise<string | undefined> {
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
		throw new ProviderRevisionReadError("unreadable", source)
	}
	return raw
}

async function readNamespaces(context: ExtensionContext) {
	const raw = await readMetadataFile(getProviderNamespacePath(context), "namespace")
	if (raw === undefined) return undefined
	try {
		return namespaceSchema.parse(JSON.parse(raw))
	} catch {
		throw new ProviderRevisionReadError("invalid", "namespace")
	}
}

/** Namespace bindings survive reservation loss. An unknown client must select a profile explicitly. */
export async function readProviderRevision(context: ExtensionContext): Promise<ProviderRevision | undefined> {
	const namespaces = await readNamespaces(context)
	const raw = await readMetadataFile(getProviderRevisionPath(context), "revision")
	const client = providerClientId()
	const namespace = namespaces?.namespaces[client]
	if (raw === undefined) return namespaces === undefined ? undefined : { version: 1, namespace }
	let reservation: z.infer<typeof revisionSchema>
	try {
		reservation = revisionSchema.parse(JSON.parse(raw))
	} catch {
		throw new ProviderRevisionReadError("invalid", "revision", namespace)
	}
	if (namespace && reservation.namespace && namespace !== reservation.namespace)
		throw new ProviderRevisionReadError("invalid", "namespace", namespace)
	if (
		reservation.namespace &&
		Object.entries(namespaces?.namespaces ?? {}).some(
			([id, value]) => id !== client && value === reservation.namespace,
		)
	)
		throw new ProviderRevisionReadError("invalid", "namespace", namespace)
	return { ...reservation, namespace: namespace ?? reservation.namespace }
}

/** Append an immutable binding under the JSON writer's lock before any encrypted record can be acknowledged. */
async function bindProviderNamespace(context: ExtensionContext, namespace: string): Promise<void> {
	const file = getProviderNamespacePath(context)
	const client = providerClientId()
	const current = await readNamespaces(context)
	if (current?.namespaces[client] === namespace) return
	await safeWriteJson(
		file,
		{},
		{
			merge: (existing) => {
				if (existing === null) {
					// The merge API uses null for both absent and damaged files. Check existence while its lock is held.
					try {
						statSync(file)
					} catch (error) {
						if (getErrorCode(error) === "ENOENT") return { version: 1, namespaces: { [client]: namespace } }
						throw new ProviderRevisionReadError("unreadable", "namespace")
					}
					throw new ProviderRevisionReadError("invalid", "namespace")
				}
				const parsed = namespaceSchema.safeParse(existing)
				if (!parsed.success) throw new ProviderRevisionReadError("invalid", "namespace")
				const bound = parsed.data.namespaces[client]
				if (
					(bound && bound !== namespace) ||
					Object.entries(parsed.data.namespaces).some(([id, value]) => id !== client && value === namespace)
				)
					throw new ProviderRevisionReadError("invalid", "namespace")
				return { version: 1, namespaces: { ...parsed.data.namespaces, [client]: namespace } }
			},
		},
	)
}

/** Reserve before the encrypted store. Never roll a reservation back after a failed store. */
export async function reserveProviderRevision(
	context: ExtensionContext,
	revision: string,
	namespace: string,
): Promise<void> {
	await bindProviderNamespace(context, namespace)
	await safeWriteJson(getProviderRevisionPath(context), { version: 1, namespace, revision })
}
