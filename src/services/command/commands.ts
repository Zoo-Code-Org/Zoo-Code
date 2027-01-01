import fs from "fs/promises"
import { constants, type BigIntStats } from "fs"
import * as path from "path"
import { parseFrontmatter } from "../../utils/safeFrontmatter"
import { getGlobalRooDirectory, getProjectRooDirectoryForCwd } from "../roo-config"
import { getBuiltInCommands, getBuiltInCommand, getBuiltInCommandNames } from "./built-in-commands"

/**
 * Maximum depth for resolving symlinks to prevent cyclic symlink loops
 */
const MAX_DEPTH = 5
const MAX_SCAN_ENTRIES = 4096

export interface Command {
	name: string
	content: string
	source: "global" | "project" | "built-in"
	filePath: string
	description?: string
	argumentHint?: string
	mode?: string
}

/**
 * Information about a resolved command file
 */
interface CommandFileInfo {
	/** Original path (symlink path if symlinked, otherwise the file path) */
	originalPath: string
	/** Resolved path (target of symlink if symlinked, otherwise the file path) */
	resolvedPath: string
}

/**
 * Discover command files with bounded work and one open directory at a time.
 */
async function collectCommandFiles(dirPath: string): Promise<CommandFileInfo[]> {
	const files: CommandFileInfo[] = []
	const visitedDirectories = new Set<string>()
	const pending: { path: string; depth: number; kind: "directory" | "symlink" }[] = [
		{ path: dirPath, depth: 0, kind: "directory" },
	]
	let remainingEntries = MAX_SCAN_ENTRIES

	// Visit shallower paths first so an alias reached near the depth limit
	// cannot prevent discovery through a shorter path to the same directory.
	for (const item of pending) {
		try {
			if (item.kind === "directory") {
				if (remainingEntries === 0) {
					continue
				}

				const identity = await fs.realpath(item.path)
				if (visitedDirectories.has(identity)) {
					continue
				}

				const directory = await fs.opendir(item.path)
				visitedDirectories.add(identity)
				const entries = []
				for await (const entry of directory) {
					entries.push(entry)
					if (--remainingEntries === 0) break
				}

				// Preserve name order within the entries admitted by the scan budget.
				entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
				for (const entry of entries) {
					const fullPath = path.resolve(item.path, entry.name)
					if (entry.isFile() && isMarkdownFile(entry.name)) {
						files.push({ originalPath: fullPath, resolvedPath: fullPath })
					} else if (item.depth < MAX_DEPTH && entry.isSymbolicLink()) {
						pending.push({ path: fullPath, depth: item.depth + 1, kind: "symlink" })
					}
				}
			} else {
				const target = await fs.readlink(item.path)
				const resolvedTarget = path.resolve(path.dirname(item.path), target)
				const stats = await fs.lstat(resolvedTarget)
				if (stats.isFile() && isMarkdownFile(resolvedTarget)) {
					files.push({ originalPath: item.path, resolvedPath: resolvedTarget })
				} else if (item.depth < MAX_DEPTH) {
					if (stats.isDirectory()) {
						pending.push({ path: resolvedTarget, depth: item.depth + 1, kind: "directory" })
					} else if (stats.isSymbolicLink()) {
						pending.push({ path: resolvedTarget, depth: item.depth + 1, kind: "symlink" })
					}
				}
			}
		} catch {
			// Skip unreadable directories and invalid symlinks.
		}
	}

	return files
}

/**
 * Get all available commands from built-in, global, and project directories
 * Priority order: project > global > built-in (later sources override earlier ones)
 */
export async function getCommands(cwd: string): Promise<Command[]> {
	const commands = new Map<string, Command>()

	// Add built-in commands first (lowest priority)
	const builtInCommands = await getBuiltInCommands()
	for (const command of builtInCommands) {
		commands.set(command.name, command)
	}

	// Scan global commands (override built-in)
	const globalDir = path.join(getGlobalRooDirectory(), "commands")
	await scanCommandDirectory(globalDir, "global", commands)

	// Scan project commands (highest priority - override both global and built-in)
	const projectDir = path.join(getProjectRooDirectoryForCwd(cwd), "commands")
	await scanCommandDirectory(projectDir, "project", commands)

	return Array.from(commands.values())
}

/**
 * Get a specific command by name (optimized to avoid scanning all commands)
 * Priority order: project > global > built-in
 * Denial by authorizeFile stops lookup before reading content or trying another source.
 */
export async function getCommand(
	cwd: string,
	name: string,
	authorizeFile?: (target: Pick<Command, "filePath" | "source"> & { entryPath: string }) => Promise<boolean>,
): Promise<Command | undefined> {
	if (!isCommandName(name)) {
		return undefined
	}

	const directories = [
		{ source: "project", directory: getProjectRooDirectoryForCwd(cwd) },
		{ source: "global", directory: getGlobalRooDirectory() },
	] as const

	for (const { source, directory } of directories) {
		const candidate = path.join(directory, "commands", `${name}.md`)
		const filePath = await resolveCommandFile(candidate)
		if (!filePath) {
			continue
		}

		const approvedVersion = authorizeFile ? await fs.stat(filePath, { bigint: true }) : undefined
		if (authorizeFile) {
			if (!(await authorizeFile({ filePath, source, entryPath: candidate }))) {
				return undefined
			}
			// The command may have been redirected while the approval was pending.
			if ((await resolveCommandFile(candidate)) !== filePath) {
				throw new Error("The slash command file changed during approval.")
			}
		}

		const command = await loadCommandFile(filePath, name, source, approvedVersion)
		if (command) {
			// Keep the selected directory entry for open and delete actions.
			return { ...command, filePath: candidate }
		}
		// An unreadable selected entry must not select a lower-priority command.
		throw new Error(`The selected slash command could not be read: ${candidate}`)
	}

	return getBuiltInCommand(name)
}

// Accept one filename stem. Check both separator styles and disallow Windows stream syntax.
export function isCommandName(name: string): boolean {
	return (
		typeof name === "string" &&
		!!name &&
		name !== "." &&
		name !== ".." &&
		!name.includes("/") &&
		!name.includes("\\") &&
		!name.includes(":") &&
		!name.includes("\0")
	)
}

async function resolveCommandFile(candidate: string): Promise<string | undefined> {
	try {
		const filePath = await fs.realpath(candidate)
		return (await fs.stat(filePath)).isFile() ? filePath : undefined
	} catch {
		return undefined
	}
}

async function loadCommandFile(
	filePath: string,
	name: string,
	source: "global" | "project",
	approvedVersion?: BigIntStats,
): Promise<Command | undefined> {
	if (approvedVersion) {
		const content = await readApprovedCommandFile(filePath, approvedVersion)
		return parseCommandFile(content, filePath, name, source)
	}
	try {
		const content = await fs.readFile(filePath, "utf-8")

		return parseCommandFile(content, filePath, name, source)
	} catch {
		// Directory doesn't exist or can't be read
		return undefined
	}
}

function isSameCommandVersion(expected: BigIntStats, actual: BigIntStats): boolean {
	return (
		expected.isFile() &&
		actual.isFile() &&
		expected.ino !== 0n &&
		expected.ino === actual.ino &&
		(process.platform === "win32" || expected.dev === actual.dev) &&
		expected.size === actual.size &&
		expected.mtimeNs === actual.mtimeNs &&
		expected.ctimeNs === actual.ctimeNs
	)
}

async function readApprovedCommandFile(filePath: string, approvedVersion: BigIntStats): Promise<string> {
	const handle = await fs.open(
		filePath,
		constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
	)
	try {
		if (!isSameCommandVersion(approvedVersion, await handle.stat({ bigint: true }))) {
			throw new Error("The slash command file changed during approval.")
		}
		const content = await handle.readFile("utf-8")
		if (
			!isSameCommandVersion(approvedVersion, await handle.stat({ bigint: true })) ||
			!isSameCommandVersion(approvedVersion, await fs.stat(filePath, { bigint: true }))
		) {
			throw new Error("The slash command file changed during approval.")
		}
		return content
	} finally {
		await handle.close()
	}
}

function parseCommandFile(content: string, filePath: string, name: string, source: "global" | "project"): Command {
	let parsed
	let description: string | undefined
	let argumentHint: string | undefined
	let mode: string | undefined
	let commandContent: string

	try {
		// Try to parse frontmatter with gray-matter
		parsed = parseFrontmatter(content)
		description =
			typeof parsed.data.description === "string" && parsed.data.description.trim()
				? parsed.data.description.trim()
				: undefined
		argumentHint =
			typeof parsed.data["argument-hint"] === "string" && parsed.data["argument-hint"].trim()
				? parsed.data["argument-hint"].trim()
				: undefined
		mode = typeof parsed.data.mode === "string" && parsed.data.mode.trim() ? parsed.data.mode.trim() : undefined
		commandContent = parsed.content.trim()
	} catch {
		// If frontmatter parsing fails, treat the entire content as command content
		description = undefined
		argumentHint = undefined
		mode = undefined
		commandContent = content.trim()
	}

	return {
		name,
		content: commandContent,
		source,
		filePath,
		description,
		argumentHint,
		mode,
	}
}

/**
 * Get command names for autocomplete
 */
export async function getCommandNames(cwd: string): Promise<string[]> {
	const names = new Set(await getBuiltInCommandNames())
	for (const config of [getGlobalRooDirectory(), getProjectRooDirectoryForCwd(cwd)]) {
		for (const { originalPath } of await collectCommandFiles(path.join(config, "commands"))) {
			const name = getCommandNameFromFile(path.basename(originalPath))
			if (isCommandName(name)) {
				names.add(name)
			}
		}
	}
	return [...names]
}

/**
 * Scan a specific command directory (supports symlinks)
 */
async function scanCommandDirectory(
	dirPath: string,
	source: "global" | "project",
	commands: Map<string, Command>,
): Promise<void> {
	const fileInfo = await collectCommandFiles(dirPath)
	for (const { originalPath, resolvedPath } of fileInfo) {
		const commandName = getCommandNameFromFile(path.basename(originalPath))
		try {
			const content = await fs.readFile(resolvedPath, "utf-8")
			if (source === "project" || !commands.has(commandName)) {
				commands.set(commandName, parseCommandFile(content, resolvedPath, commandName, source))
			}
		} catch (error) {
			console.warn(`Failed to read command file ${resolvedPath}:`, error)
		}
	}
}

/**
 * Extract command name from filename (strip .md extension only)
 */
export function getCommandNameFromFile(filename: string): string {
	if (filename.toLowerCase().endsWith(".md")) {
		return filename.slice(0, -3)
	}
	return filename
}

/**
 * Check if a file is a markdown file
 */
export function isMarkdownFile(filename: string): boolean {
	return filename.toLowerCase().endsWith(".md")
}
