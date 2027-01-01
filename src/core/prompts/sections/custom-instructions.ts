import fs from "fs/promises"
import path from "path"
import { constants } from "fs"

import { isLanguage } from "@roo-code/types"

import type { SystemPromptSettings } from "../types"

import { LANGUAGES } from "../../../shared/language"
import {
	getRooDirectoriesForCwd,
	getAllRooDirectoriesForCwd,
	getAgentsDirectoriesForCwd,
} from "../../../services/roo-config"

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

async function safeReadFile(filePath: string, failures?: InstructionFailureCollector): Promise<string> {
	try {
		const content = await fs.readFile(filePath, "utf-8")
		return content.trim()
	} catch (err) {
		if (failures) {
			collectInstructionFailure(failures, filePath, err)
			return ""
		}
		const errorCode = (err as NodeJS.ErrnoException).code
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
		collectInstructionFailure(failures, dirPath, err)
		return false
	}
}

const MAX_DEPTH = 5
const MAX_RULE_ENTRIES = 4096
const MAX_RULE_BYTES = 4 * 1024 * 1024

function createRuleTraversal() {
	return {
		directories: new Set<string>(),
		files: new Set<string>(),
		entriesLeft: MAX_RULE_ENTRIES,
		bytesLeft: MAX_RULE_BYTES,
	}
}

type RuleTraversal = ReturnType<typeof createRuleTraversal>

function takeRuleEntry(traversal: RuleTraversal, sourcePath: string, failures?: InstructionFailureCollector): boolean {
	if (traversal.entriesLeft === 0) return false
	if (--traversal.entriesLeft === 0) {
		collectInstructionFailure(failures, sourcePath, { code: "E2BIG" })
	}
	return true
}

async function getSymlinkTarget(symlinkPath: string): Promise<string> {
	const linkTarget = await fs.readlink(symlinkPath)
	const symlinkDir = path.dirname(symlinkPath)
	// Relative targets are resolved from the actual location of the link.
	try {
		return path.resolve(await fs.realpath(symlinkDir), linkTarget)
	} catch {
		return path.resolve(symlinkDir, linkTarget)
	}
}

async function readDirectoryRule(
	filename: string,
	traversal: RuleTraversal,
	failures?: InstructionFailureCollector,
): Promise<string | undefined> {
	const file = await fs.open(filename, constants.O_RDONLY | constants.O_NONBLOCK)
	try {
		const stats = await file.stat()
		if (!stats.isFile()) return
		if (stats.size > traversal.bytesLeft) {
			collectInstructionFailure(failures, filename, { code: "EFBIG" })
			return
		}

		// Read at most one byte past the reported size to detect growth without an unbounded read.
		const buffer = Buffer.allocUnsafe(stats.size + 1)
		let length = 0
		while (length < buffer.length) {
			const { bytesRead } = await file.read(buffer, length, buffer.length - length, null)
			if (bytesRead === 0) break
			length += bytesRead
		}
		traversal.bytesLeft -= Math.min(length, traversal.bytesLeft)
		if (length > stats.size) {
			collectInstructionFailure(failures, filename, { code: "EFBIG" })
			return
		}
		return buffer.toString("utf-8", 0, length).trim()
	} finally {
		await file.close()
	}
}

/**
 * Read rules in alphabetical order. A queue lets us enumerate one directory at a time
 * without keeping a stack of open handles or following an alias more than once.
 */
async function readTextFilesFromDirectory(
	dirPath: string,
	traversal: RuleTraversal,
	failures?: InstructionFailureCollector,
): Promise<Array<{ filename: string; content: string }>> {
	const pending = [{ directory: dirPath, depth: 0 }]
	const candidates: Array<{ originalPath: string; resolvedPath: string }> = []

	for (const { directory, depth } of pending) {
		if (traversal.entriesLeft === 0) break
		try {
			const identity = await fs.realpath(directory)
			if (traversal.directories.has(identity)) continue

			const dir = await fs.opendir(directory)
			traversal.directories.add(identity)
			for await (const entry of dir) {
				takeRuleEntry(traversal, directory, failures)
				const fullPath = path.resolve(entry.parentPath || directory, entry.name)
				let sourcePath = fullPath
				try {
					if (entry.isFile()) {
						candidates.push({ originalPath: fullPath, resolvedPath: fullPath })
					} else if (entry.isDirectory()) {
						pending.push({ directory: fullPath, depth })
					} else if (depth + 1 <= MAX_DEPTH && entry.isSymbolicLink()) {
						sourcePath = await getSymlinkTarget(fullPath)
						const stats = await fs.stat(sourcePath)
						if (stats.isFile()) {
							candidates.push({ originalPath: fullPath, resolvedPath: sourcePath })
						} else if (stats.isDirectory()) {
							pending.push({ directory: sourcePath, depth: depth + 2 })
						}
					}
				} catch (err) {
					collectInstructionFailure(failures, sourcePath, err)
				}
				if (traversal.entriesLeft === 0) break
			}
		} catch (err) {
			collectInstructionFailure(failures, directory, err)
		}
	}

	// Sort on the link name, but continue to display the target path.
	candidates.sort((a, b) =>
		path.basename(a.originalPath).toLowerCase().localeCompare(path.basename(b.originalPath).toLowerCase()),
	)
	const files: Array<{ filename: string; content: string }> = []
	for (const { resolvedPath } of candidates) {
		if (!shouldIncludeRuleFile(resolvedPath)) continue
		try {
			const identity = await fs.realpath(resolvedPath)
			if (traversal.files.has(identity)) continue
			traversal.files.add(identity)
			const content = await readDirectoryRule(identity, traversal, failures)
			if (content !== undefined) files.push({ filename: resolvedPath, content })
		} catch (err) {
			collectInstructionFailure(failures, resolvedPath, err)
		}
	}
	return files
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
	const traversal = createRuleTraversal()
	// Use recursive discovery only if enableSubfolderRules is true
	const rooDirectories = enableSubfolderRules ? await getAllRooDirectoriesForCwd(cwd) : getRooDirectoriesForCwd(cwd)

	// Check for .roo/rules/ directories in order (global, project-local, and optionally subfolders)
	for (const rooDir of rooDirectories) {
		const rulesDir = path.join(rooDir, "rules")
		if (!takeRuleEntry(traversal, rulesDir, failures)) break
		if (await directoryExists(rulesDir, failures)) {
			const files = await readTextFilesFromDirectory(rulesDir, traversal, failures)
			if (files.length > 0) {
				const content = formatDirectoryContent(files, cwd)
				rules.push(content)
			}
		}
	}

	// If we found rules in .roo/rules/ directories, return them
	if (rules.length > 0) {
		return "\n# Rules from .roo directories:\n\n" + rules.join("\n\n")
	}

	// Fall back to existing behavior for legacy .roorules/.clinerules files
	const ruleFiles = [".roorules", ".clinerules"]

	for (const file of ruleFiles) {
		const content = await safeReadFile(path.join(cwd, file), failures)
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
async function readAgentRulesFile(filePath: string, failures?: InstructionFailureCollector): Promise<string> {
	let resolvedPath = filePath
	try {
		const stats = await fs.lstat(filePath)
		if (stats.isSymbolicLink()) {
			resolvedPath = await getSymlinkTarget(filePath)
			// An agent rules source is a file, even when its filename is a symlink.
			if (!(await fs.stat(resolvedPath)).isFile()) return ""
		}
	} catch (err) {
		collectInstructionFailure(failures, resolvedPath, err)
		return ""
	}

	return safeReadFile(resolvedPath, failures)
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
			const content = await readAgentRulesFile(agentPath, failures)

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
		const localContent = await readAgentRulesFile(localPath, failures)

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

	// When subfolder rules are disabled, only load from root
	if (!enableSubfolderRules) {
		const content = await loadAgentRulesFileFromDirectory(cwd, false, cwd, failures)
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
		const content = await loadAgentRulesFileFromDirectory(directory, showPath, cwd, failures)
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
		const traversal = createRuleTraversal()
		// Use recursive discovery only if enableSubfolderRules is true
		const rooDirectories = enableSubfolderRules
			? await getAllRooDirectoriesForCwd(cwd)
			: getRooDirectoriesForCwd(cwd)

		// Check for .roo/rules-${mode}/ directories in order (global, project-local, and optionally subfolders)
		for (const rooDir of rooDirectories) {
			const modeRulesDir = path.join(rooDir, `rules-${mode}`)
			if (!takeRuleEntry(traversal, modeRulesDir, failures)) break
			if (await directoryExists(modeRulesDir, failures)) {
				const files = await readTextFilesFromDirectory(modeRulesDir, traversal, failures)
				if (files.length > 0) {
					const content = formatDirectoryContent(files, cwd)
					modeRules.push(content)
				}
			}
		}

		// If we found mode-specific rules in .roo/rules-${mode}/ directories, use them
		if (modeRules.length > 0) {
			modeRuleContent = "\n" + modeRules.join("\n\n")
			usedRuleFile = `rules-${mode} directories`
		} else {
			// Fall back to existing behavior for legacy files
			const rooModeRuleFile = `.roorules-${mode}`
			modeRuleContent = await safeReadFile(path.join(cwd, rooModeRuleFile), failures)
			if (modeRuleContent) {
				usedRuleFile = rooModeRuleFile
			} else {
				const clineModeRuleFile = `.clinerules-${mode}`
				modeRuleContent = await safeReadFile(path.join(cwd, clineModeRuleFile), failures)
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
