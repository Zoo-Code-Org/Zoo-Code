import fs from "fs/promises"
import * as path from "path"
import { Dirent } from "fs"
import { parseFrontmatter } from "../../utils/safeFrontmatter"
import { getGlobalRooDirectory, getProjectRooDirectoryForCwd } from "../roo-config"
import { getBuiltInCommands, getBuiltInCommand, getBuiltInCommandNames } from "./built-in-commands"

/**
 * Maximum depth for resolving symlinks to prevent cyclic symlink loops
 */
const MAX_DEPTH = 5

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
 * Recursively resolve a symbolic link and collect command file info
 */
async function resolveCommandSymLink(symlinkPath: string, fileInfo: CommandFileInfo[], depth: number): Promise<void> {
	// Avoid cyclic symlinks
	if (depth > MAX_DEPTH) {
		return
	}
	try {
		// Get the symlink target
		const linkTarget = await fs.readlink(symlinkPath)
		// Resolve the target path (relative to the symlink location)
		const resolvedTarget = path.resolve(path.dirname(symlinkPath), linkTarget)

		// Check if the target is a file (use lstat to detect nested symlinks)
		const stats = await fs.lstat(resolvedTarget)
		if (stats.isFile()) {
			// Only include markdown files
			if (isMarkdownFile(resolvedTarget)) {
				// For symlinks to files, store the symlink path as original and target as resolved
				fileInfo.push({ originalPath: symlinkPath, resolvedPath: resolvedTarget })
			}
		} else if (stats.isDirectory()) {
			// Read the target directory and process its entries
			const entries = await fs.readdir(resolvedTarget, { withFileTypes: true })
			const directoryPromises: Promise<void>[] = []
			for (const entry of entries) {
				directoryPromises.push(resolveCommandDirectoryEntry(entry, resolvedTarget, fileInfo, depth + 1))
			}
			await Promise.all(directoryPromises)
		} else if (stats.isSymbolicLink()) {
			// Handle nested symlinks
			await resolveCommandSymLink(resolvedTarget, fileInfo, depth + 1)
		}
	} catch {
		// Skip invalid symlinks
	}
}

/**
 * Recursively resolve directory entries and collect command file paths
 */
async function resolveCommandDirectoryEntry(
	entry: Dirent,
	dirPath: string,
	fileInfo: CommandFileInfo[],
	depth: number,
): Promise<void> {
	// Avoid cyclic symlinks
	if (depth > MAX_DEPTH) {
		return
	}

	const fullPath = path.resolve(entry.parentPath || dirPath, entry.name)
	if (entry.isFile()) {
		// Only include markdown files
		if (isMarkdownFile(entry.name)) {
			// Regular file - both original and resolved paths are the same
			fileInfo.push({ originalPath: fullPath, resolvedPath: fullPath })
		}
	} else if (entry.isSymbolicLink()) {
		// Await the resolution of the symbolic link
		await resolveCommandSymLink(fullPath, fileInfo, depth + 1)
	}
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
	authorizeFile?: (target: Pick<Command, "filePath" | "source">) => Promise<boolean>,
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

		if (authorizeFile) {
			if (!(await authorizeFile({ filePath, source }))) {
				return undefined
			}
			// The command may have been redirected while the approval was pending.
			if ((await resolveCommandFile(candidate)) !== filePath) {
				throw new Error("The slash command file changed during approval.")
			}
		}

		const command = await loadCommandFile(filePath, name, source)
		if (command) {
			// Keep the selected directory entry for open and delete actions.
			return { ...command, filePath: candidate }
		}
		// An unreadable higher-priority entry still shadows lower-priority names.
		return undefined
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
): Promise<Command | undefined> {
	try {
		const content = await fs.readFile(filePath, "utf-8")

		return parseCommandFile(content, filePath, name, source)
	} catch {
		// Directory doesn't exist or can't be read
		return undefined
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
		for (const { originalPath } of await discoverCommandFiles(path.join(config, "commands"))) {
			const name = getCommandNameFromFile(path.basename(originalPath))
			if (isCommandName(name)) {
				names.add(name)
			}
		}
	}
	return [...names]
}

async function discoverCommandFiles(dirPath: string): Promise<CommandFileInfo[]> {
	try {
		const entries = await fs.readdir(dirPath, { withFileTypes: true })
		const fileInfo: CommandFileInfo[] = []
		await Promise.all(entries.map((entry) => resolveCommandDirectoryEntry(entry, dirPath, fileInfo, 0)))
		return fileInfo
	} catch {
		return []
	}
}

/**
 * Scan a specific command directory (supports symlinks)
 */
async function scanCommandDirectory(
	dirPath: string,
	source: "global" | "project",
	commands: Map<string, Command>,
): Promise<void> {
	const fileInfo = await discoverCommandFiles(dirPath)

	// Process each collected file
	for (const { originalPath, resolvedPath } of fileInfo) {
		// Command name comes from the original path (symlink name if symlinked)
		const commandName = getCommandNameFromFile(path.basename(originalPath))

		try {
			const content = await fs.readFile(resolvedPath, "utf-8")

			// Project commands override global ones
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
