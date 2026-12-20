import path from "path"
import { fileExistsAtPath } from "../../utils/fs"
import fs from "fs/promises"
import fsSync from "fs"
import ignore, { Ignore } from "ignore"
import * as vscode from "vscode"
import { WorkspaceIgnoreRules } from "./WorkspaceIgnoreRules"

const lineCountOptions = new Set(["-n", "-c", "--lines", "--bytes"])
const commandOptionValues: Record<string, ReadonlySet<string>> = {
	head: lineCountOptions,
	tail: lineCountOptions,
	grep: new Set([
		"-A",
		"-B",
		"-C",
		"-D",
		"-d",
		"-m",
		"--after-context",
		"--before-context",
		"--context",
		"--devices",
		"--directories",
		"--max-count",
		"--exclude",
		"--exclude-dir",
		"--include",
	]),
	awk: new Set(["-F", "-v", "--field-separator", "--assign"]),
}

function unquoteOperand(raw: string): string {
	return raw.replace(/"([^"]*)"|'([^']*)'/g, (_quoted, doubleQuoted, singleQuoted) => doubleQuoted ?? singleQuoted)
}

export const LOCK_TEXT_SYMBOL = "\u{1F512}"

/**
 * Controls LLM access to files by enforcing ignore patterns.
 * Designed to be instantiated once in Cline.ts and passed to file manipulation services.
 * Uses the 'ignore' library to support standard .gitignore syntax in .rooignore files.
 */
export class RooIgnoreController {
	private cwd: string
	private ignoreInstance: Ignore
	private disposables: vscode.Disposable[] = []
	rooIgnoreContent: string | undefined
	private readonly workspaceRules?: WorkspaceIgnoreRules

	constructor(cwd: string, scope: "directory" | "workspace" = "directory") {
		this.cwd = cwd
		this.ignoreInstance = ignore()
		this.rooIgnoreContent = undefined
		// Set up file watcher for .rooignore
		if (scope === "workspace") this.workspaceRules = new WorkspaceIgnoreRules(cwd)
		else this.setupFileWatcher()
	}

	/**
	 * Initialize the controller by loading custom patterns
	 * Must be called after construction and before using the controller
	 */
	async initialize(): Promise<void> {
		await (this.workspaceRules?.initialize() ?? this.loadRooIgnore())
	}

	/**
	 * Set up the file watcher for .rooignore changes
	 */
	private setupFileWatcher(): void {
		const rooignorePattern = new vscode.RelativePattern(this.cwd, ".rooignore")
		const fileWatcher = vscode.workspace.createFileSystemWatcher(rooignorePattern)

		// Watch for changes and updates
		this.disposables.push(
			fileWatcher.onDidChange(() => {
				this.loadRooIgnore()
			}),
			fileWatcher.onDidCreate(() => {
				this.loadRooIgnore()
			}),
			fileWatcher.onDidDelete(() => {
				this.loadRooIgnore()
			}),
		)

		// Add fileWatcher itself to disposables
		this.disposables.push(fileWatcher)
	}

	/**
	 * Load custom patterns from .rooignore if it exists
	 */
	private async loadRooIgnore(): Promise<void> {
		try {
			// Reset ignore instance to prevent duplicate patterns
			this.ignoreInstance = ignore()
			const ignorePath = path.join(this.cwd, ".rooignore")
			if (await fileExistsAtPath(ignorePath)) {
				const content = await fs.readFile(ignorePath, "utf8")
				this.rooIgnoreContent = content
				this.ignoreInstance.add(content)
				this.ignoreInstance.add(".rooignore")
			} else {
				this.rooIgnoreContent = undefined
			}
		} catch (error) {
			// Should never happen: reading file failed even though it exists
			console.error("Unexpected error loading .rooignore:", error)
		}
	}

	/**
	 * Check if a file should be accessible to the LLM
	 * Automatically resolves symlinks
	 * @param filePath - Path to check (relative to cwd)
	 * @returns true if file is accessible, false if ignored
	 */
	validateAccess(filePath: string): boolean {
		if (this.workspaceRules) return this.workspaceRules.validateAccess(filePath)
		// Always allow access if .rooignore does not exist
		if (!this.rooIgnoreContent) {
			return true
		}
		try {
			const absolutePath = path.resolve(this.cwd, filePath)

			// Follow symlinks to get the real path
			let realPath: string
			try {
				realPath = fsSync.realpathSync(absolutePath)
			} catch {
				// If realpath fails (file doesn't exist, broken symlink, etc.),
				// use the original path
				realPath = absolutePath
			}

			// Convert real path to relative for .rooignore checking
			const relativePath = path.relative(this.cwd, realPath).toPosix()

			// Check if the real path is ignored
			return !this.ignoreInstance.ignores(relativePath)
		} catch {
			// Allow access to files outside cwd or on errors (backward compatibility)
			return true
		}
	}

	/**
	 * Check if a terminal command should be allowed to execute based on file access patterns
	 * @param command - Terminal command to validate
	 * @param workingDirectory - The directory where the command will run
	 * @returns The first blocked path, or undefined
	 */
	validateCommand(command: string, workingDirectory = this.cwd): string | undefined {
		if (!this.workspaceRules && !this.rooIgnoreContent) {
			return undefined
		}

		// Check literal file arguments in the leading command.
		const [name = "", ...args] = command.match(/(?:"[^"]*"|'[^']*'|[^\s"'|;&])+|[|;&]/g) ?? []
		const commandName = name.toLowerCase()
		const powerShell = ["get-content", "gc", "select-string", "sls", "type"].includes(commandName)
		const usesPattern = ["grep", "awk", "sed", "select-string", "sls"].includes(commandName)
		if (
			!usesPattern &&
			!["cat", "less", "more", "head", "tail", "get-content", "gc", "type"].includes(commandName)
		) {
			return undefined
		}

		let needsPattern = usesPattern
		let parseOptions = true
		for (let index = 0; index < args.length; index++) {
			const raw = args[index]
			if (raw === "|" || raw === ";" || raw === "&") break

			const arg = unquoteOperand(raw)
			if (parseOptions && raw === "--") {
				parseOptions = false
				continue
			}
			if (parseOptions && raw.startsWith("-")) {
				const separator = arg.indexOf(powerShell ? ":" : "=")
				const shortValue = usesPattern && !powerShell && /^-[ef]./.test(arg)
				const endOfOption = separator !== -1 ? separator : shortValue ? 2 : arg.length
				const optionName = arg.slice(0, endOfOption)
				const option = powerShell ? optionName.toLowerCase() : optionName
				const inlineValue = arg.slice(separator === -1 ? endOfOption : endOfOption + 1)
				const patternFile = usesPattern && ["-f", "--file"].includes(option)
				if (usesPattern && ["-e", "--regexp", "-pattern"].includes(option)) {
					needsPattern = false
					if (!inlineValue) index++
				} else if (patternFile || ["-path", "-literalpath"].includes(option)) {
					if (patternFile) needsPattern = false
					const operand = inlineValue || args[++index]
					if (!operand) break
					const file = inlineValue || unquoteOperand(operand)
					if (file && !this.validateAccess(path.resolve(workingDirectory, file))) return file
				} else if (!inlineValue && commandOptionValues[commandName]?.has(option)) {
					index++
				}
				continue
			}
			if (needsPattern) {
				needsPattern = false
				continue
			}
			if (arg && !this.validateAccess(path.resolve(workingDirectory, arg))) return arg
		}

		return undefined
	}

	/**
	 * Filter an array of paths, removing those that should be ignored
	 * @param paths - Array of paths to filter (relative to cwd)
	 * @returns Array of allowed paths
	 */
	filterPaths(paths: string[]): string[] {
		try {
			return paths
				.map((p) => ({
					path: p,
					allowed: this.validateAccess(p),
				}))
				.filter((x) => x.allowed)
				.map((x) => x.path)
		} catch (error) {
			console.error("Error filtering paths:", error)
			return [] // Fail closed for security
		}
	}

	/**
	 * Clean up resources when the controller is no longer needed
	 */
	dispose(): void {
		this.workspaceRules?.dispose()
		this.disposables.forEach((d) => d.dispose())
		this.disposables = []
	}

	/**
	 * Get formatted instructions about the .rooignore file for the LLM
	 * @returns Formatted instructions or undefined if .rooignore doesn't exist
	 */
	getInstructions(): string | undefined {
		if (this.workspaceRules) {
			return this.workspaceRules.hasRules()
				? `# .rooignore\n\nZoo checks file access against the rules for each applicable workspace root. In list_files, ${LOCK_TEXT_SYMBOL} marks a blocked path. Skip blocked paths.`
				: undefined
		}
		if (!this.rooIgnoreContent) {
			return undefined
		}

		return `# .rooignore\n\n(The following is provided by a root-level .rooignore file where the user has specified files and directories that should not be accessed. When using list_files, you'll notice a ${LOCK_TEXT_SYMBOL} next to files that are blocked. Attempting to access the file's contents e.g. through read_file will result in an error.)\n\n${this.rooIgnoreContent}\n.rooignore`
	}
}
