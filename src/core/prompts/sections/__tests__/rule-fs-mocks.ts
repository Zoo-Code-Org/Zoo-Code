import type { Dirent } from "fs"
import type fs from "fs/promises"

// Adapt the existing directory fixtures to the streaming Node API.
export function mockRuleDirectory(list: (directory: string) => Promise<Array<Partial<Dirent>>>) {
	return (async (directory: string) => {
		const entries = (await list(directory)) ?? []
		return (async function* () {
			for (const entry of entries) {
				yield {
					...entry,
					isDirectory: entry.isDirectory ?? (() => false),
					isSymbolicLink: entry.isSymbolicLink ?? (() => false),
				}
			}
		})()
		// The loader reads the directory only through its async iterator.
	}) as unknown as typeof fs.opendir
}

export function mockRuleFile(
	stat: (filename: string) => Promise<{ isFile(): boolean }>,
	readFile: (filename: string, encoding: "utf-8") => Promise<string>,
) {
	return (async (filename: string) => {
		let data = Buffer.alloc(0)
		let position = 0
		return {
			async stat() {
				const stats = await stat(filename)
				if (stats.isFile()) data = Buffer.from((await readFile(filename, "utf-8")) ?? "")
				return { ...stats, size: data.length }
			},
			async read(buffer: Buffer, offset: number, length: number) {
				const bytesRead = data.copy(buffer, offset, position, position + length)
				position += bytesRead
				return { bytesRead, buffer }
			},
			async close() {},
		}
	}) as typeof fs.open
}
