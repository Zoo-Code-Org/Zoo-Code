import * as fs from "node:fs/promises"
import * as path from "node:path"
import type { ExtensionContext } from "vscode"
import { withFileLock } from "../../utils/fileLock"

/** All windows that share extension storage use the same lock before changing the active record. */
export async function withProviderSettingsLock<T>(context: ExtensionContext, operation: () => Promise<T>): Promise<T> {
	const directory = context.globalStorageUri.fsPath
	await fs.mkdir(directory, { recursive: true })
	return withFileLock(path.join(directory, "zoo-active-provider"), operation)
}
