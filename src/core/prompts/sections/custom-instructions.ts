import fs from "fs/promises"
import path from "path"
import ignore from "ignore"

import { isLanguage } from "@roo-code/types"

import type { SystemPromptSettings } from "../types"

import { LANGUAGES } from "../../../shared/language"
import {
	getGlobalRooDirectory,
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

type RuleAccess = (source: string, target: string, directory?: boolean) => boolean

function relativeWithin(root: string, target: string): string | undefined {
	const relative = path.relative(root, target)
	if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
		return undefined
	}
	return relative
}

async function resolveRulePath(source: string, failures?: InstructionFailureCollector): Promise<string | undefined> {
	try {
		return await fs.realpath(source)
	} catch (error) {
		collectInstructionFailure(failures, source, error)
		return undefined
	}
}

async function createRuleAccess(cwd: string, failures?: InstructionFailureCollector) {
	const workspace = await resolveRulePath(cwd, failures)
	const global = getGlobalRooDirectory()
	const patterns = ignore()
	let ignoreAvailable = false

	if (workspace) {
		const ignorePath = path.join(workspace, ".rooignore")
		try {
			const target = await fs.realpath(ignorePath)
			if (relativeWithin(workspace, target) !== undefined) {
				patterns.add(await fs.readFile(target, "utf-8"))
				ignoreAvailable = true
			}
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | null)?.code
			ignoreAvailable = code === "ENOENT"
			collectInstructionFailure(failures, ignorePath, error)
		}
		patterns.add(".rooignore")
	}

	function isIgnored(relative: string | undefined, directory: boolean): boolean {
		return !!relative && patterns.ignores(relative.split(path.sep).join("/") + (directory ? "/" : ""))
	}

	const project: RuleAccess = (source, target, directory = false) => {
		if (!workspace || !ignoreAvailable) return false
		const relativeTarget = relativeWithin(workspace, target)
		return (
			relativeTarget !== undefined &&
			!isIgnored(relativeTarget, directory) &&
			!isIgnored(relativeWithin(path.resolve(cwd), source), directory)
		)
	}

	return {
		project,
		async forDirectory(rooDir: string): Promise<RuleAccess> {
			// Only the independently discovered user configuration can grant access outside the workspace.
			if (
				rooDir !== global ||
				!workspace ||
				relativeWithin(path.resolve(cwd), rooDir) !== undefined ||
				relativeWithin(workspace, rooDir) !== undefined
			) {
				return project
			}
			const root = await resolveRulePath(rooDir, failures)
			if (!root || relativeWithin(workspace, root) !== undefined) return project
			return (_source, target) =>
				relativeWithin(root, target) !== undefined && relativeWithin(workspace, target) === undefined
		},
	}
}

async function readProjectRule(
	source: string,
	access: RuleAccess,
	failures?: InstructionFailureCollector,
): Promise<string> {
	const target = await resolveRulePath(source, failures)
	return target && access(source, target) ? safeReadFile(target, failures) : ""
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

async function readTextFilesFromDirectory(
	dirPath: string,
	access: RuleAccess,
	failures?: InstructionFailureCollector,
): Promise<Array<{ filename: string; content: string }>> {
	const files: Array<{ filename: string; content: string; sortKey: string }> = []

	async function walk(source: string, target: string, depth: number): Promise<void> {
		try {
			const entries = await fs.readdir(target, { withFileTypes: true, recursive: true })
			await Promise.all(
				entries.map(async (entry) => {
					if (!entry.isFile() && !entry.isSymbolicLink()) return
					const entryPath = path.resolve(entry.parentPath || target, entry.name)
					const original = path.join(source, path.relative(target, entryPath))
					const resolved = await resolveRulePath(entryPath, failures)
					if (!resolved || !access(original, resolved)) return

					try {
						const stats = await fs.stat(resolved)
						if (stats.isFile() && shouldIncludeRuleFile(resolved)) {
							const content = await safeReadFile(resolved)
							files.push({ filename: resolved, content, sortKey: original })
						} else if (entry.isSymbolicLink() && stats.isDirectory() && depth < MAX_DEPTH) {
							if (access(original, resolved, true)) await walk(original, resolved, depth + 1)
						}
					} catch (error) {
						collectInstructionFailure(failures, resolved, error)
					}
				}),
			)
		} catch (error) {
			collectInstructionFailure(failures, target, error)
		}
	}

	const target = await resolveRulePath(dirPath, failures)
	if (target && access(dirPath, target, true) && (await directoryExists(target, failures))) {
		await walk(dirPath, target, 0)
	}

	return files
		.sort((a, b) => path.basename(a.sortKey).toLowerCase().localeCompare(path.basename(b.sortKey).toLowerCase()))
		.map(({ filename, content }) => ({ filename, content }))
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
	return loadGenericRules(cwd, enableSubfolderRules, await createRuleAccess(cwd, failures), failures)
}

async function loadGenericRules(
	cwd: string,
	enableSubfolderRules: boolean,
	access: Awaited<ReturnType<typeof createRuleAccess>>,
	failures?: InstructionFailureCollector,
): Promise<string> {
	const rules: string[] = []
	// Use recursive discovery only if enableSubfolderRules is true
	const rooDirectories = enableSubfolderRules ? await getAllRooDirectoriesForCwd(cwd) : getRooDirectoriesForCwd(cwd)

	// Check for .roo/rules/ directories in order (global, project-local, and optionally subfolders)
	for (const rooDir of rooDirectories) {
		const rulesDir = path.join(rooDir, "rules")
		const files = await readTextFilesFromDirectory(rulesDir, await access.forDirectory(rooDir), failures)
		if (files.length > 0) {
			rules.push(formatDirectoryContent(files, cwd))
		}
	}

	// If we found rules in .roo/rules/ directories, return them
	if (rules.length > 0) {
		return "\n# Rules from .roo directories:\n\n" + rules.join("\n\n")
	}

	// Fall back to existing behavior for legacy .roorules/.clinerules files
	const ruleFiles = [".roorules", ".clinerules"]

	for (const file of ruleFiles) {
		const content = await readProjectRule(path.join(cwd, file), access.project, failures)
		if (content) {
			return `\n# Rules from ${file}:\n${content}\n`
		}
	}

	return ""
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
	access: RuleAccess,
	showPath: boolean,
	cwd: string,
	failures?: InstructionFailureCollector,
): Promise<string> {
	// Try both filenames - AGENTS.md (standard) first, then AGENT.md (alternative)
	const filenames = ["AGENTS.md", "AGENT.md"]
	const results: string[] = []
	const displayPath = cwd ? path.relative(cwd, directory) : directory

	for (const filename of filenames) {
		try {
			const agentPath = path.join(directory, filename)
			const content = await readProjectRule(agentPath, access, failures)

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
		const localContent = await readProjectRule(localPath, access, failures)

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
	access: RuleAccess,
	enableSubfolderRules: boolean,
	failures?: InstructionFailureCollector,
): Promise<string> {
	const agentRules: string[] = []

	// When subfolder rules are disabled, only load from root
	if (!enableSubfolderRules) {
		const content = await loadAgentRulesFileFromDirectory(cwd, access, false, cwd, failures)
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
		const content = await loadAgentRulesFileFromDirectory(directory, access, showPath, cwd, failures)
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
	const access = await createRuleAccess(cwd, failures)

	// Get the enableSubfolderRules setting (default: false)
	const enableSubfolderRules = options.settings?.enableSubfolderRules ?? false

	// Load mode-specific rules if mode is provided
	let modeRuleContent = ""
	let usedRuleFile = ""

	if (mode) {
		const modeRules: string[] = []
		// Use recursive discovery only if enableSubfolderRules is true
		const rooDirectories = enableSubfolderRules
			? await getAllRooDirectoriesForCwd(cwd)
			: getRooDirectoriesForCwd(cwd)

		// Check for .roo/rules-${mode}/ directories in order (global, project-local, and optionally subfolders)
		for (const rooDir of rooDirectories) {
			const modeRulesDir = path.join(rooDir, `rules-${mode}`)
			const files = await readTextFilesFromDirectory(modeRulesDir, await access.forDirectory(rooDir), failures)
			if (files.length > 0) {
				modeRules.push(formatDirectoryContent(files, cwd))
			}
		}

		// If we found mode-specific rules in .roo/rules-${mode}/ directories, use them
		if (modeRules.length > 0) {
			modeRuleContent = "\n" + modeRules.join("\n\n")
			usedRuleFile = `rules-${mode} directories`
		} else {
			// Fall back to existing behavior for legacy files
			const rooModeRuleFile = `.roorules-${mode}`
			modeRuleContent = await readProjectRule(path.join(cwd, rooModeRuleFile), access.project, failures)
			if (modeRuleContent) {
				usedRuleFile = rooModeRuleFile
			} else {
				const clineModeRuleFile = `.clinerules-${mode}`
				modeRuleContent = await readProjectRule(path.join(cwd, clineModeRuleFile), access.project, failures)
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
		const agentRulesContent = await loadAllAgentRulesFiles(cwd, access.project, enableSubfolderRules, failures)
		if (agentRulesContent && agentRulesContent.trim()) {
			rules.push(agentRulesContent.trim())
		}
	}

	// Add generic rules
	const genericRuleContent = await loadGenericRules(cwd, enableSubfolderRules, access, failures)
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
