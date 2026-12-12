import { getErrorCode } from "../../utils/errorCode"
import path from "node:path"
import fs from "node:fs/promises"
import { constants } from "node:fs"
import { z } from "zod"
import type OpenAI from "openai"

const operations = ["list_files", "read_file", "search_files"] as const
export type Operation = (typeof operations)[number]
export const operationSchema = z.enum(operations)
const inputSchema = z
	.object({
		path: z.string().max(1024),
		offset: z.number().int().positive().nullish(),
		query: z.string().min(1).max(256).optional(),
	})
	.strict()

export function workspaceTools(allowed: Operation[]): OpenAI.Chat.ChatCompletionFunctionTool[] {
	return allowed.map((name) => ({
		type: "function",
		function: {
			name,
			description: {
				list_files: "List one directory.",
				read_file: "Read text from a 1-based line offset.",
				search_files: "Find literal text below a directory. Limit the path for large projects.",
			}[name],
			parameters: {
				type: "object",
				properties: {
					path: { type: "string" },
					...(name === "search_files"
						? { query: { type: "string" } }
						: name === "read_file"
							? { offset: { type: "integer" } }
							: {}),
				},
				required: name === "search_files" ? ["path", "query"] : ["path"],
				additionalProperties: false,
			},
		},
	}))
}

export async function inspectWorkspace(
	cwd: string,
	operation: Operation,
	input: unknown,
	allowed: (file: string, root: string) => boolean,
	signal: AbortSignal,
) {
	const { path: requested, offset: line, query } = inputSchema.parse(input)
	const offset = line ?? 1
	const root = await fs.realpath(cwd)
	const contained = (file: string) => {
		const relative = path.relative(root, file)
		if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) return false
		return !relative.split(path.sep).some((segment) => segment.toLowerCase() === ".git")
	}
	const check = async (file: string) => {
		signal.throwIfAborted()
		if (!contained(file) || !allowed(file, root)) return false
		const real = await fs.realpath(file)
		return real === file && contained(real) && allowed(real, root)
	}
	const target = path.resolve(root, requested)
	if (!(await check(target))) throw new Error("Access denied.")
	let incomplete = false
	const notice = "\n[Scan incomplete. Some file content exceeds the read limit.]"
	const read = async (file: string) => {
		const expected = await fs.lstat(file, { bigint: true })
		if (!expected.isFile()) return ""
		const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
		try {
			signal.throwIfAborted()
			// A parent directory can be replaced during open and restored before check().
			// Match the descriptor to the approved file on both sides of the open.
			const stat = await handle.stat({ bigint: true })
			const current = await fs.lstat(file, { bigint: true })
			if (
				!stat.isFile() ||
				stat.ino === 0n ||
				[expected, current].some((entry) => entry.dev !== stat.dev || entry.ino !== stat.ino) ||
				!(await check(file))
			)
				throw new Error("Access denied.")
			const buffer = Buffer.alloc(256 * 1024)
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
			if (bytesRead < stat.size) incomplete = true
			const bytes = buffer.subarray(0, bytesRead)
			return bytes.includes(0) ? "" : bytes.toString("utf8")
		} finally {
			await handle.close()
		}
	}
	if (operation === "read_file") {
		const lines = (await read(target)).split("\n")
		const result = lines.slice(offset - 1, offset + 199).join("\n")
		return incomplete || result.length > 8000 ? result.slice(0, 7800) + notice : result
	}
	if (operation === "search_files" && !query) throw new Error("Supply a search query.")
	const directories = [target]
	let output = ""
	const limited = () => output.slice(0, 7800) + "\n[Limit reached. Narrow the path.]"
	let remaining = 500
	while (directories.length) {
		const directory = directories.shift()!
		try {
			if (!(await check(directory))) continue
			for await (const entry of await fs.opendir(directory)) {
				signal.throwIfAborted()
				if (--remaining < 0 || output.length >= 7800) return limited()
				if (entry.isSymbolicLink()) continue
				const absolute = path.join(directory, entry.name)
				try {
					if (!(await check(absolute))) continue
					const relative = path.relative(root, absolute)
					if (operation === "list_files") output += relative + (entry.isDirectory() ? "/" : "") + "\n"
					else if (entry.isDirectory()) {
						if (entry.name !== "node_modules") directories.push(absolute)
					} else if (entry.isFile() && query) {
						const lines = (await read(absolute)).split("\n")
						for (let i = 0; i < lines.length; i++) {
							if (lines[i].includes(query))
								output += relative + ":" + (i + 1) + ":" + lines[i].slice(0, 300) + "\n"
							if (output.length >= 7800) return limited()
						}
					}
				} catch (error) {
					if (getErrorCode(error) !== "ENOENT") throw error
				}
			}
		} catch (error) {
			if (directory === target || getErrorCode(error) !== "ENOENT") throw error
		}
	}
	return output.slice(0, 7800) + (incomplete ? notice : "")
}
