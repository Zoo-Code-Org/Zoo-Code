import { randomUUID } from "crypto"
import * as vscode from "vscode"

const scheme = "zoo-edit-preview"
const files = new Map<string, { bytes: Uint8Array; ctime: number; mtime: number }>()

export function createDiffPreview(fileName: string, content: string): vscode.Uri {
	const uri = vscode.Uri.from({ scheme, path: `/${randomUUID()}-${fileName}` })
	const now = Date.now()
	files.set(uri.path, { bytes: Buffer.from(content), ctime: now, mtime: now })
	return uri
}

export function discardDiffPreview(uri: vscode.Uri): void {
	files.delete(uri.path)
}

export function registerDiffPreviews(): vscode.Disposable {
	const changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>()
	const getFile = (uri: vscode.Uri) => {
		const file = files.get(uri.path)
		if (!file) {
			throw vscode.FileSystemError.FileNotFound(uri)
		}
		return file
	}
	const unsupported = () => {
		throw vscode.FileSystemError.NoPermissions()
	}
	const registration = vscode.workspace.registerFileSystemProvider(
		scheme,
		{
			onDidChangeFile: changes.event,
			watch: () => ({ dispose() {} }),
			stat(uri) {
				if (uri.path === "/") {
					return { type: vscode.FileType.Directory, ctime: 0, mtime: 0, size: 0 }
				}
				const { bytes, ctime, mtime } = getFile(uri)
				return { type: vscode.FileType.File, size: bytes.byteLength, ctime, mtime }
			},
			readDirectory(uri) {
				if (uri.path !== "/") throw vscode.FileSystemError.FileNotADirectory(uri)
				return Array.from(files.keys(), (file) => [file.slice(1), vscode.FileType.File])
			},
			createDirectory: unsupported,
			delete: unsupported,
			rename: unsupported,
			readFile: (uri) => getFile(uri).bytes,
			writeFile(uri, bytes, options) {
				const file = getFile(uri)
				if (!options.overwrite) {
					throw vscode.FileSystemError.FileExists(uri)
				}
				file.bytes = bytes
				file.mtime = Math.max(file.mtime + 1, Date.now())
				changes.fire([{ type: vscode.FileChangeType.Changed, uri }])
			},
		},
		{ isCaseSensitive: true },
	)
	return {
		dispose: () => {
			registration.dispose()
			changes.dispose()
			files.clear()
		},
	}
}
