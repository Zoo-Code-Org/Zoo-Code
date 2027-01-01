import path from "path"
import fs from "fs/promises"
import fsSync from "fs"
import ignore, { Ignore } from "ignore"
import * as vscode from "vscode"

export const LOCK_TEXT_SYMBOL = "\u{1F512}"

function workspaceRelativePath(root: string, target: string): string | undefined {
	const relative = path.relative(root, target)
	if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
		return undefined
	}
	return relative
}

function resolveTargetPath(target: string): string {
	let current = target
	for (;;) {
		try {
			return path.resolve(fsSync.realpathSync.native(current), path.relative(current, target))
		} catch (error) {
			const parent = path.dirname(current)
			if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === current) {
				throw error
			}
			// Writes may name a new file. Walk to an existing parent only when the
			// entry is absent; a dangling symlink cannot be evaluated safely.
			try {
				fsSync.lstatSync(current)
			} catch (statError) {
				if ((statError as NodeJS.ErrnoException).code !== "ENOENT") {
					throw statError
				}
				current = parent
				continue
			}
			throw error
		}
	}
}

/**
 * Controls LLM access to files by enforcing ignore patterns.
 * Designed to be instantiated once in Cline.ts and passed to file manipulation services.
 * Uses the 'ignore' library to support standard .gitignore syntax in .rooignore files.
 */
export class RooIgnoreController {
	private cwd: string
	private ignoreInstance: Ignore
	private reloadVersion = 0
	private publishedVersion = 0
	private disposables: vscode.Disposable[] = []
	rooIgnoreContent: string | undefined

	constructor(cwd: string, watch = true) {
		this.cwd = cwd
		this.ignoreInstance = ignore()
		this.rooIgnoreContent = undefined
		// Set up file watcher for .rooignore
		if (watch) {
			this.setupFileWatcher()
		}
	}

	/** Load a one-time policy for a file scan. Only a missing .rooignore permits an empty policy. */
	static async loadSnapshot(cwd: string): Promise<RooIgnoreController> {
		const controller = new RooIgnoreController(cwd, false)
		const ignorePath = path.join(cwd, ".rooignore")
		let handle: Awaited<ReturnType<typeof fs.open>>
		try {
			handle = await fs.open(ignorePath, fsSync.constants.O_RDONLY | (fsSync.constants.O_NONBLOCK ?? 0))
		} catch (error) {
			if (error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT") {
				// ENOENT from a linked policy target is a failed policy, not an absent entry.
				try {
					await fs.lstat(ignorePath)
				} catch (statError) {
					if (statError instanceof Error && (statError as NodeJS.ErrnoException).code === "ENOENT") {
						return controller
					}
					throw statError
				}
			}
			throw error
		}
		let content: string
		try {
			if (!(await handle.stat()).isFile()) {
				throw new Error("The .rooignore policy is not a regular file.")
			}
			content = await handle.readFile("utf8")
		} finally {
			await handle.close()
		}
		controller.setIgnoreContent(content)
		return controller
	}

	private setIgnoreContent(content: string): void {
		this.rooIgnoreContent = content
		this.ignoreInstance.add(content)
		this.ignoreInstance.add(".rooignore")
	}

	/**
	 * Initialize the controller by loading custom patterns
	 * Must be called after construction and before using the controller
	 */
	async initialize(): Promise<void> {
		await this.queueReload()
	}

	private queueReload(): Promise<void> {
		// A new event may complete even if an older policy read never settles.
		return this.loadRooIgnore(++this.reloadVersion)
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
				void this.queueReload()
			}),
			fileWatcher.onDidCreate(() => {
				void this.queueReload()
			}),
			fileWatcher.onDidDelete(() => {
				void this.queueReload()
			}),
		)

		// Add fileWatcher itself to disposables
		this.disposables.push(fileWatcher)
	}

	/**
	 * Load custom patterns from .rooignore if it exists
	 */
	private async loadRooIgnore(version: number): Promise<void> {
		try {
			const snapshot = await RooIgnoreController.loadSnapshot(this.cwd)
			// A late read must not replace a newer successful policy.
			if (version > this.publishedVersion) {
				this.publishedVersion = version
				this.ignoreInstance = snapshot.ignoreInstance
				this.rooIgnoreContent = snapshot.rooIgnoreContent
			}
		} catch (error) {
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
		// Always allow access if .rooignore does not exist
		if (!this.rooIgnoreContent) {
			return true
		}
		try {
			const root = path.resolve(this.cwd)
			const target = path.resolve(root, filePath)
			const requestedName = workspaceRelativePath(root, target)
			if (requestedName && this.ignoreInstance.ignores(requestedName.split(path.sep).join("/"))) {
				return false
			}

			const realRoot = fsSync.realpathSync.native(root)
			const physicalName = workspaceRelativePath(realRoot, target)
			if (physicalName && this.ignoreInstance.ignores(physicalName.split(path.sep).join("/"))) {
				return false
			}
			const realName = workspaceRelativePath(realRoot, resolveTargetPath(target))
			// Outside targets have no workspace-relative name. The root itself has
			// an empty name, which the ignore library does not accept.
			return !realName || !this.ignoreInstance.ignores(realName.split(path.sep).join("/"))
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code
			if (code !== "ENOTDIR" && code !== "ENAMETOOLONG") return false
			// Allow a non-path command operand only if its name cannot be opened.
			try {
				fsSync.lstatSync(path.resolve(this.cwd, filePath))
				return false
			} catch (statError) {
				return (statError as NodeJS.ErrnoException).code === code
			}
		}
	}

	/**
	 * Check if a terminal command should be allowed to execute based on file access patterns
	 * @param command - Terminal command to validate
	 * @returns path of file that is being accessed if it is being accessed, undefined if command is allowed
	 */
	validateCommand(command: string): string | undefined {
		// Always allow if no .rooignore exists
		if (!this.rooIgnoreContent) {
			return undefined
		}

		// Split command into parts and get the base command
		const parts = command.trim().split(/\s+/)
		const baseCommand = parts[0].toLowerCase()

		// Commands that read file contents
		const fileReadingCommands = [
			// Unix commands
			"cat",
			"less",
			"more",
			"head",
			"tail",
			"grep",
			"awk",
			"sed",
			// PowerShell commands and aliases
			"get-content",
			"gc",
			"type",
			"select-string",
			"sls",
		]

		if (fileReadingCommands.includes(baseCommand)) {
			// Check each argument that could be a file path
			for (let i = 1; i < parts.length; i++) {
				const arg = parts[i]
				// Skip command flags/options (both Unix and PowerShell style)
				if (arg.startsWith("-") || arg.startsWith("/")) {
					continue
				}
				// Ignore PowerShell parameter names
				if (arg.includes(":")) {
					continue
				}
				// Validate file access
				if (!this.validateAccess(arg)) {
					return arg
				}
			}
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
		this.disposables.forEach((d) => d.dispose())
		this.disposables = []
	}

	/**
	 * Get formatted instructions about the .rooignore file for the LLM
	 * @returns Formatted instructions or undefined if .rooignore doesn't exist
	 */
	getInstructions(): string | undefined {
		if (!this.rooIgnoreContent) {
			return undefined
		}

		return `# .rooignore\n\n(The following is provided by a root-level .rooignore file where the user has specified files and directories that should not be accessed. When using list_files, you'll notice a ${LOCK_TEXT_SYMBOL} next to files that are blocked. Attempting to access the file's contents e.g. through read_file will result in an error.)\n\n${this.rooIgnoreContent}\n.rooignore`
	}
}
