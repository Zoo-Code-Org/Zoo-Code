import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"

/** Replace a shim storage snapshot synchronously without exposing a new or rewritten file to other users. */
export function writePrivateJson(filePath: string, data: Record<string, unknown>): void {
	const json = JSON.stringify(data, null, 2)
	const dir = path.dirname(filePath)
	fs.mkdirSync(dir, { recursive: true })
	const tempPath = path.join(dir, `.${path.basename(filePath)}.${randomUUID()}.tmp`)
	// Create privately before writing any data. Replacing the inode also fixes the mode on older files.
	const fd = fs.openSync(tempPath, "wx", 0o600)
	try {
		try {
			fs.writeFileSync(fd, json)
		} finally {
			fs.closeSync(fd)
		}
		fs.renameSync(tempPath, filePath)
	} catch (error) {
		fs.rmSync(tempPath, { force: true })
		throw error
	}
}
