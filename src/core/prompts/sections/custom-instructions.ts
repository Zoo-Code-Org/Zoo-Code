import fs from "fs/promises"
import path from "path"
import { Dirent } from "fs"

import { isLanguage } from "@roo-code/types"

import type { SystemPromptSettings } from "../types"

import { LANGUAGES } from "../../../shared/language"
import {
	getRooDirectoriesForCwd,
	getGlobalRooDirectory,
	getAllRooDirectoriesForCwd,
	getAgentsDirectoriesForCwd,
} from "../../../services/roo-config"

import { isWithin, readProjectRuleFile, resolveProjectRulePath } from "./project-rule-files"

export interface InstructionReadFailure {
	sourcePath: string
	code: string
}

export type InstructionFailureCollector = InstructionReadFailure[]

// Absence codes mean an optional source is not there; they are not read failures (FR6).
const ABSENT_SOURCE_CODES = ["ENOENT", "ENOTDIR", "EISDIR"]

function collectInstructionFailure(
	failures: InstructionFailureCollector | undefined,
	sourcePath: string,
	error: unknown,
): void {
	const errorCode = (error as NodeJS.ErrnoException | null)?.code
	const code = typeof errorCode === "string" ? errorCode : "UNKNOWN"
	if (!ABSENT_SOURCE_CODES.includes(code)) {
		failures?.push({ sourcePath, code })
	}
}

function warnRejectedProjectRule(filePath: string, error: unknown): void {
	if (error && typeof error === "object" && "code" in error && error.code === "ERR_RULE_PATH") {
		console.warn(`Skipped project rule outside the workspace or changed during lookup: ${filePath}`)
	}
}

async function safeReadFile(
	filePath: string,
	failures?: InstructionFailureCollector,
	projectRoot?: string,
): Promise<string> {
	try {
		const content = projectRoot
			? await readProjectRuleFile(projectRoot, filePath)
			: await fs.readFile(filePath, "utf-8")
		return content.trim()
	} catch (err) {
		warnRejectedProjectRule(filePath, err)
		if (failures) {
			collectInstructionFailure(failures, filePath, err)
			return ""
		}
		const errorCode = (err as NodeJS.ErrnoException).code
		if (projectRoot && (errorCode === "ERR_RULE_PATH" || errorCode === "ELOOP" || errorCode === "ENOTDIR"))
			return ""
		if (!errorCode || !["ENOENT", "EISDIR"].includes(errorCode)) {
			throw err
		}
		return ""
	}
}

/**
 * Check if a directory exists
 */
async function directoryExists(dirPath: string, failures?: InstructionFailureCollector): Promise<boolean> {
	try {
		const stats = await fs.stat(dirPath)
		return stats.isDirectory()
	} catch (err) {
		warnRejectedProjectRule(dirPath, err)
		collectInstructionFailure(failures, dirPath, err)
		return false
	}
}

const MAX_DEPTH = 5

/**
 * Recursively resolve directory entries and collect file paths
 */
async function resolveDirectoryEntry(
	entry: Dirent,
	dirPath: string,
	fileInfo: Array<{ originalPath: string; resolvedPath: string }>,
	depth: number,
	failures?: InstructionFailureCollector,
	projectRoot?: string,
): Promise<void> {
	// Avoid cyclic symlinks
	if (depth > MAX_DEPTH) {
		return
	}

	const fullPath = path.resolve(entry.parentPath || dirPath, entry.name)
	if (entry.isFile()) {
		// Regular file - both original and resolved paths are the same
		fileInfo.push({ originalPath: fullPath, resolvedPath: fullPath })
	} else if (entry.isSymbolicLink()) {
		// Await the resolution of the symbolic link
		await resolveSymLink(fullPath, fileInfo, depth + 1, failures, projectRoot)
	}
}

/**
 * Recursively resolve a symbolic link and collect file paths
 */
async function resolveSymLink(
	symlinkPath: string,
	fileInfo: Array<{ originalPath: string; resolvedPath: string }>,
	depth: number,
	failures?: InstructionFailureCollector,
	projectRoot?: string,
): Promise<void> {
	// Avoid cyclic symlinks
	if (depth > MAX_DEPTH) {
		return
	}
	let sourcePath = symlinkPath
	try {
		// Get the symlink target
		const linkTarget = await fs.readlink(symlinkPath)
		// Resolve the target path relative to the symlink's real parent directory.
		// We must use realpath on the parent directory because the symlink itself
		// may be inside a symlinked directory. Relative symlink targets are resolved
		// by the filesystem relative to the symlink's actual location, not the path
		// used to access it.
		const symlinkDir = path.dirname(symlinkPath)
		let realSymlinkDir: string
		try {
			realSymlinkDir = await fs.realpath(symlinkDir)
		} catch {
			realSymlinkDir = symlinkDir
		}
		const resolvedTarget = path.resolve(realSymlinkDir, linkTarget)

		// Check if the target is a file
		sourcePath = resolvedTarget
		const authorizedTarget = projectRoot
			? await resolveProjectRulePath(projectRoot, resolvedTarget)
			: resolvedTarget
		const stats = await fs.stat(authorizedTarget)
		if (stats.isFile()) {
			// For symlinks to files, store the symlink path as original and target as resolved
			fileInfo.push({
				originalPath: symlinkPath,
				resolvedPath: resolvedTarget,
			})
		} else if (stats.isDirectory()) {
			const anotherEntries = await fs.readdir(authorizedTarget, {
				withFileTypes: true,
				recursive: true,
			})
			// Collect promises for recursive calls within the directory
			const directoryPromises: Promise<void>[] = []
			for (const anotherEntry of anotherEntries) {
				directoryPromises.push(
					resolveDirectoryEntry(anotherEntry, authorizedTarget, fileInfo, depth + 1, failures, projectRoot),
				)
			}
			// Wait for all entries in the resolved directory to be processed
			await Promise.all(directoryPromises)
		} else if (stats.isSymbolicLink()) {
			// Handle nested symlinks by awaiting the recursive call
			await resolveSymLink(resolvedTarget, fileInfo, depth + 1, failures, projectRoot)
		}
	} catch (err) {
		warnRejectedProjectRule(symlinkPath, err)
		collectInstructionFailure(failures, sourcePath, err)
	}
}

/**
 * Read all text files from a directory in alphabetical order
 */
async function readTextFilesFromDirectory(
	dirPath: string,
	failures?: InstructionFailureCollector,
	projectRoot?: string,
): Promise<Array<{ filename: string; content: string }>> {
	try {
		const entries = await fs.readdir(dirPath, {
			withFileTypes: true,
			recursive: true,
		})

		// Process all entries - regular files and symlinks that might point to files
		// Store both original path (for sorting) and resolved path (for reading)
		const fileInfo: Array<{ originalPath: string; resolvedPath: string }> = []
		// Collect promises for the initial resolution calls
		const initialPromises: Promise<void>[] = []

		for (const entry of entries) {
			initialPromises.push(resolveDirectoryEntry(entry, dirPath, fileInfo, 0, failures, projectRoot))
		}

		// Wait for all asynchronous operations (including recursive ones) to complete
		await Promise.all(initialPromises)

		const fileContents = await Promise.all(
			fileInfo.map(async ({ originalPath, resolvedPath }) => {
				try {
					// Check if it's a file (not a directory)
					const stats = await fs.stat(resolvedPath)
					if (stats.isFile()) {
						// Filter out cache files and system files that shouldn't be in rules
						if (!shouldIncludeRuleFile(resolvedPath)) {
							return null
						}
						// No collector: a read error must throw so the catch below records it and drops the entry.
						const content = projectRoot
							? (await readProjectRuleFile(projectRoot, resolvedPath)).trim()
							: await safeReadFile(resolvedPath)
						// Use resolvedPath for display to maintain existing behavior
						return { filename: resolvedPath, content, sortKey: originalPath }
					}
					return null
				} catch (err) {
					warnRejectedProjectRule(resolvedPath, err)
					collectInstructionFailure(failures, resolvedPath, err)
					return null
				}
			}),
		)

		// Filter out null values (directories, failed reads, or excluded files)
		const filteredFiles = fileContents.filter(
			(item): item is { filename: string; content: string; sortKey: string } => item !== null,
		)

		// Sort files alphabetically by the original filename (case-insensitive) to ensure consistent order
		// For symlinks, this will use the symlink name, not the target name
		return filteredFiles
			.sort((a, b) => {
				const filenameA = path.basename(a.sortKey).toLowerCase()
				const filenameB = path.basename(b.sortKey).toLowerCase()
				return filenameA.localeCompare(filenameB)
			})
			.map(({ filename, content }) => ({ filename, content }))
	} catch (err) {
		warnRejectedProjectRule(dirPath, err)
		collectInstructionFailure(failures, dirPath, err)
		return []
	}
}

/**
 * Format content from multiple files with filenames as headers
 * @param files - Array of files with filename (absolute path) and content
 * @param cwd - Current working directory for computing relative paths
 */
function formatDirectoryContent(files: Array<{ filename: string; content: string }>, cwd: string): string {
	if (files.length === 0) return ""

	return files
		.map((file) => {
			// Compute relative path for display
			const displayPath = path.relative(cwd, file.filename)
			return `# Rules from ${displayPath}:\n${file.content}`
		})
		.join("\n\n")
}

async function readRulesDirectory(
	rooDir: string,
	name: string,
	cwd: string,
	projectRoot: string,
	failures?: InstructionFailureCollector,
): Promise<Array<{ filename: string; content: string }>> {
	const rulesDir = path.join(rooDir, name)
	try {
		const global =
			rooDir === getGlobalRooDirectory() &&
			!isWithin(path.resolve(cwd), path.resolve(rooDir)) &&
			!isWithin(projectRoot, await fs.realpath(rooDir))
		const boundary = global ? undefined : projectRoot
		if (boundary) await resolveProjectRulePath(boundary, rulesDir)
		return (await directoryExists(rulesDir, failures))
			? await readTextFilesFromDirectory(rulesDir, failures, boundary)
			: []
	} catch (err) {
		warnRejectedProjectRule(rulesDir, err)
		collectInstructionFailure(failures, rulesDir, err)
		return []
	}
}

/**
 * Load rule files from global, project-local, and optionally subfolder directories
 * Rules are loaded in order: global first, then project-local, then subfolders (alphabetically)
 *
 * @param cwd - Current working directory (project root)
 * @param enableSubfolderRules - Whether to include rules from subdirectories (default: false)
 */
export async function loadRuleFiles(
	cwd: string,
	enableSubfolderRules: boolean = false,
	failures?: InstructionFailureCollector,
): Promise<string> {
	const rules: string[] = []
	const projectRoot = await fs.realpath(cwd).catch(() => path.resolve(cwd))
	// Use recursive discovery only if enableSubfolderRules is true
	const rooDirectories = enableSubfolderRules ? await getAllRooDirectoriesForCwd(cwd) : getRooDirectoriesForCwd(cwd)

	// Check for .roo/rules/ directories in order (global, project-local, and optionally subfolders)
	for (const rooDir of rooDirectories) {
		const files = await readRulesDirectory(rooDir, "rules", cwd, projectRoot, failures)
		if (files.length > 0) rules.push(formatDirectoryContent(files, cwd))
	}

	// If we found rules in .roo/rules/ directories, return them
	if (rules.length > 0) {
		return "\n# Rules from .roo directories:\n\n" + rules.join("\n\n")
	}

	// Fall back to existing behavior for legacy .roorules/.clinerules files
	const ruleFiles = [".roorules", ".clinerules"]

	for (const file of ruleFiles) {
		const content = await safeReadFile(path.join(cwd, file), failures, projectRoot)
		if (content) {
			return `\n# Rules from ${file}:\n${content}\n`
		}
	}

	return ""
}

/**
 * Read content from an agent rules file (AGENTS.md, AGENT.md, etc.)
 * Handles symlink resolution.
 *
 * @param filePath - Full path to the agent rules file
 * @returns File content or empty string if file doesn't exist
 */
async function readAgentRulesFile(
	filePath: string,
	projectRoot: string,
	failures?: InstructionFailureCollector,
): Promise<string> {
	let resolvedPath = filePath

	// Check if file exists and handle symlinks
	try {
		const stats = await fs.lstat(filePath)
		if (stats.isSymbolicLink()) {
			// Create a temporary fileInfo array to use with resolveSymLink
			const fileInfo: Array<{
				originalPath: string
				resolvedPath: string
			}> = []

			// Use the existing resolveSymLink function to handle symlink resolution
			await resolveSymLink(filePath, fileInfo, 0, failures, projectRoot)

			if (fileInfo.length === 0) return ""
			resolvedPath = fileInfo[0].resolvedPath
		}
	} catch (err) {
		warnRejectedProjectRule(filePath, err)
		collectInstructionFailure(failures, filePath, err)
		return ""
	}

	// Read the content from the resolved path
	return safeReadFile(resolvedPath, failures, projectRoot)
}

/**
 * Load AGENTS.md or AGENT.md file from a specific directory
 * Checks for both AGENTS.md (standard) and AGENT.md (alternative) for compatibility
 * Also loads AGENTS.local.md for personal overrides (not checked in to version control)
 * AGENTS.local.md can be loaded even if AGENTS.md doesn't exist
 *
 * @param directory - Directory to check for AGENTS.md
 * @param showPath - Whether to include the directory path in the header
 * @param cwd - Current working directory for computing relative paths (optional)
 */
async function loadAgentRulesFileFromDirectory(
	directory: string,
	projectRoot: string,
	showPath: boolean = false,
	cwd?: string,
	failures?: InstructionFailureCollector,
): Promise<string> {
	// Try both filenames - AGENTS.md (standard) first, then AGENT.md (alternative)
	const filenames = ["AGENTS.md", "AGENT.md"]
	const results: string[] = []
	const displayPath = cwd ? path.relative(cwd, directory) : directory

	for (const filename of filenames) {
		try {
			const agentPath = path.join(directory, filename)
			const content = await readAgentRulesFile(agentPath, projectRoot, failures)

			if (content) {
				// Compute relative path for display if cwd is provided
				const header = showPath
					? `# Agent Rules Standard (${filename}) from ${displayPath}:`
					: `# Agent Rules Standard (${filename}):`
				results.push(`${header}\n${content}`)

				// Found a standard file, don't check alternative
				break
			}
		} catch {
			// Silently ignore errors - agent rules files are optional
		}
	}

	// Always try to load AGENTS.local.md for personal overrides (even if AGENTS.md doesn't exist)
	try {
		const localFilename = "AGENTS.local.md"
		const localPath = path.join(directory, localFilename)
		const localContent = await readAgentRulesFile(localPath, projectRoot, failures)

		if (localContent) {
			const localHeader = showPath
				? `# Agent Rules Local (${localFilename}) from ${displayPath}:`
				: `# Agent Rules Local (${localFilename}):`
			results.push(`${localHeader}\n${localContent}`)
		}
	} catch {
		// Silently ignore errors - local agent rules file is optional
	}

	return results.join("\n\n")
}

/**
 * Load all AGENTS.md files from project root and optionally subdirectories with .roo folders
 * Returns combined content with clear path headers for each file
 *
 * @param cwd - Current working directory (project root)
 * @param enableSubfolderRules - Whether to include AGENTS.md from subdirectories (default: false)
 * @returns Combined AGENTS.md content from all locations
 */
async function loadAllAgentRulesFiles(
	cwd: string,
	enableSubfolderRules: boolean = false,
	failures?: InstructionFailureCollector,
): Promise<string> {
	const agentRules: string[] = []
	const projectRoot = await fs.realpath(cwd).catch(() => path.resolve(cwd))

	// When subfolder rules are disabled, only load from root
	if (!enableSubfolderRules) {
		const content = await loadAgentRulesFileFromDirectory(cwd, projectRoot, false, cwd, failures)
		if (content && content.trim()) {
			agentRules.push(content.trim())
		}
		return agentRules.join("\n\n")
	}

	// When enabled, load from root and all subdirectories with .roo folders
	const directories = await getAgentsDirectoriesForCwd(cwd)

	for (const directory of directories) {
		// Show path for all directories except the root
		const showPath = directory !== cwd
		const content = await loadAgentRulesFileFromDirectory(directory, projectRoot, showPath, cwd, failures)
		if (content && content.trim()) {
			agentRules.push(content.trim())
		}
	}

	return agentRules.join("\n\n")
}

export async function addCustomInstructions(
	modeCustomInstructions: string,
	globalCustomInstructions: string,
	cwd: string,
	mode: string,
	options: {
		language?: string
		rooIgnoreInstructions?: string
		settings?: SystemPromptSettings
		failures?: InstructionFailureCollector
	} = {},
): Promise<string> {
	const sections = []
	const failures = options.failures

	// Get the enableSubfolderRules setting (default: false)
	const enableSubfolderRules = options.settings?.enableSubfolderRules ?? false

	// Load mode-specific rules if mode is provided
	let modeRuleContent = ""
	let usedRuleFile = ""

	if (mode) {
		const modeRules: string[] = []
		const projectRoot = await fs.realpath(cwd).catch(() => path.resolve(cwd))
		// Use recursive discovery only if enableSubfolderRules is true
		const rooDirectories = enableSubfolderRules
			? await getAllRooDirectoriesForCwd(cwd)
			: getRooDirectoriesForCwd(cwd)

		// Check for .roo/rules-${mode}/ directories in order (global, project-local, and optionally subfolders)
		for (const rooDir of rooDirectories) {
			const files = await readRulesDirectory(rooDir, `rules-${mode}`, cwd, projectRoot, failures)
			if (files.length > 0) modeRules.push(formatDirectoryContent(files, cwd))
		}

		// If we found mode-specific rules in .roo/rules-${mode}/ directories, use them
		if (modeRules.length > 0) {
			modeRuleContent = "\n" + modeRules.join("\n\n")
			usedRuleFile = `rules-${mode} directories`
		} else {
			// Fall back to existing behavior for legacy files
			const rooModeRuleFile = `.roorules-${mode}`
			modeRuleContent = await safeReadFile(path.join(cwd, rooModeRuleFile), failures, projectRoot)
			if (modeRuleContent) {
				usedRuleFile = rooModeRuleFile
			} else {
				const clineModeRuleFile = `.clinerules-${mode}`
				modeRuleContent = await safeReadFile(path.join(cwd, clineModeRuleFile), failures, projectRoot)
				if (modeRuleContent) {
					usedRuleFile = clineModeRuleFile
				}
			}
		}
	}

	// Add language preference if provided
	if (options.language) {
		const languageName = isLanguage(options.language) ? LANGUAGES[options.language] : options.language
		sections.push(
			`Language Preference:\nYou should always speak and think in the "${languageName}" (${options.language}) language unless the user gives you instructions below to do otherwise.`,
		)
	}

	// Add global instructions first
	if (typeof globalCustomInstructions === "string" && globalCustomInstructions.trim()) {
		sections.push(`Global Instructions:\n${globalCustomInstructions.trim()}`)
	}

	// Add mode-specific instructions after
	if (typeof modeCustomInstructions === "string" && modeCustomInstructions.trim()) {
		sections.push(`Mode-specific Instructions:\n${modeCustomInstructions.trim()}`)
	}

	// Add rules - include both mode-specific and generic rules if they exist
	const rules = []

	// Add mode-specific rules first if they exist
	if (modeRuleContent && modeRuleContent.trim()) {
		if (usedRuleFile.includes(path.join(".roo", `rules-${mode}`))) {
			rules.push(modeRuleContent.trim())
		} else {
			rules.push(`# Rules from ${usedRuleFile}:\n${modeRuleContent}`)
		}
	}

	if (options.rooIgnoreInstructions) {
		rules.push(options.rooIgnoreInstructions)
	}

	// Add AGENTS.md content if enabled (default: true)
	// Load from root and optionally subdirectories with .roo folders based on enableSubfolderRules setting
	if (options.settings?.useAgentRules !== false) {
		const agentRulesContent = await loadAllAgentRulesFiles(cwd, enableSubfolderRules, failures)
		if (agentRulesContent && agentRulesContent.trim()) {
			rules.push(agentRulesContent.trim())
		}
	}

	// Add generic rules
	const genericRuleContent = await loadRuleFiles(cwd, enableSubfolderRules, failures)
	if (genericRuleContent && genericRuleContent.trim()) {
		rules.push(genericRuleContent.trim())
	}

	if (rules.length > 0) {
		sections.push(`Rules:\n\n${rules.join("\n\n")}`)
	}

	const joinedSections = sections.join("\n\n")

	return joinedSections
		? `
====

USER'S CUSTOM INSTRUCTIONS

The following additional instructions are provided by the user, and should be followed to the best of your ability.

${joinedSections}
`
		: ""
}

/**
 * Check if a file should be included in rule compilation.
 * Excludes cache files and system files that shouldn't be processed as rules.
 */
function shouldIncludeRuleFile(filename: string): boolean {
	const basename = path.basename(filename)

	const cachePatterns = [
		"*.DS_Store",
		"*.bak",
		"*.cache",
		"*.crdownload",
		"*.db",
		"*.dmp",
		"*.dump",
		"*.eslintcache",
		"*.lock",
		"*.log",
		"*.old",
		"*.part",
		"*.partial",
		"*.pyc",
		"*.pyo",
		"*.stackdump",
		"*.swo",
		"*.swp",
		"*.temp",
		"*.tmp",
		"Thumbs.db",
	]

	return !cachePatterns.some((pattern) => {
		if (pattern.startsWith("*.")) {
			const extension = pattern.slice(1)
			return basename.endsWith(extension)
		} else {
			return basename === pattern
		}
	})
}
