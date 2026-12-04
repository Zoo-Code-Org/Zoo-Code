import path from "path"
import { fileExistsAtPath } from "../../utils/fs"
import fs from "fs/promises"
import fsSync from "fs"
import ignore, { Ignore } from "ignore"
import * as vscode from "vscode"
import delay from "delay"
import { getErrorCode } from "../../utils/errorCode"

export const LOCK_TEXT_SYMBOL = "\u{1F512}"

/**
 * Controls LLM access to files by enforcing ignore patterns.
 * Designed to be instantiated once in Cline.ts and passed to file manipulation services.
 * Uses the 'ignore' library to support standard .gitignore syntax in .rooignore files.
 */
export class RooIgnoreController {
	private cwd: string
	private ignoreInstance: Ignore
	private readonly roots = new Map<string, vscode.Disposable[]>()
	private readonly otherRootIgnores = new Map<string, { content: string; instance: Ignore }>()
	private readonly pendingRoots = new Set<string>()
	private readonly latestLoad = new Map<string, object>()
	private disposables: vscode.Disposable[] = []
	rooIgnoreContent: string | undefined

	constructor(cwd: string) {
		this.cwd = cwd
		this.ignoreInstance = ignore()
		this.rooIgnoreContent = undefined
		this.reconcileRoots()
		this.disposables.push(
			vscode.workspace.onDidChangeWorkspaceFolders(() => {
				for (const root of this.reconcileRoots()) void this.loadRooIgnore(root)
			}),
		)
	}

	/**
	 * Initialize the controller by loading custom patterns
	 * Must be called after construction and before using the controller
	 */
	async initialize(): Promise<void> {
		await Promise.all(Array.from(this.roots.keys(), (root) => this.loadRooIgnore(root)))
	}

	private reconcileRoots(): string[] {
		const workspaceRoots = vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath) ?? []
		const current = new Map(workspaceRoots.map((root) => [path.resolve(root), root]))
		current.set(path.resolve(this.cwd), this.cwd)
		for (const [root, watchers] of this.roots) {
			if (current.get(path.resolve(root)) === root) continue
			watchers.forEach((watcher) => watcher.dispose())
			this.roots.delete(root)
			this.otherRootIgnores.delete(root)
			this.pendingRoots.delete(root)
			this.latestLoad.delete(root)
		}
		const added: string[] = []
		for (const root of current.values()) {
			if (this.roots.has(root)) continue
			this.pendingRoots.add(root)
			this.roots.set(root, this.setupFileWatcher(root))
			added.push(root)
		}
		return added
	}

	private setupFileWatcher(root: string): vscode.Disposable[] {
		const rooignorePattern = new vscode.RelativePattern(root, ".rooignore")
		const fileWatcher = vscode.workspace.createFileSystemWatcher(rooignorePattern)

		return [
			fileWatcher,
			fileWatcher.onDidChange(() => {
				void this.loadRooIgnore(root)
			}),
			fileWatcher.onDidCreate(() => {
				void this.loadRooIgnore(root)
			}),
			fileWatcher.onDidDelete(() => {
				void this.loadRooIgnore(root)
			}),
		]
	}

	/**
	 * Load custom patterns from .rooignore if it exists
	 */
	private async loadRooIgnore(root: string): Promise<void> {
		if (!this.roots.has(root)) return
		const load = {}
		this.latestLoad.set(root, load)
		try {
			const instance = ignore()
			const ignorePath = path.join(root, ".rooignore")
			let content: string | undefined
			if (await fileExistsAtPath(ignorePath)) {
				try {
					content = await fs.readFile(ignorePath, "utf8")
				} catch (error) {
					if (!this.pendingRoots.has(root) || this.latestLoad.get(root) !== load) throw error
					// A newly opened root may be temporarily unavailable. Keep it blocked
					// until a retry, or a later watcher event, loads a definitive result.
					await delay(100)
					if (this.latestLoad.get(root) !== load) return
					try {
						content = await fs.readFile(ignorePath, "utf8")
					} catch (retryError) {
						if (getErrorCode(retryError) !== "ENOENT") throw retryError
					}
				}
			}
			// Folder changes and watcher notifications can supersede a read while it is in flight.
			if (this.latestLoad.get(root) !== load) return
			if (content !== undefined) instance.add(content).add(".rooignore")
			if (root === this.cwd) {
				this.rooIgnoreContent = content
				this.ignoreInstance = instance
			} else if (content !== undefined) {
				this.otherRootIgnores.set(root, { content, instance })
			} else {
				this.otherRootIgnores.delete(root)
			}
			this.pendingRoots.delete(root)
		} catch (error) {
			if (this.latestLoad.get(root) === load) {
				console.error("Unexpected error loading .rooignore:", error)
			}
		}
	}

	private resolveThroughExistingParent(absolutePath: string): string {
		let ancestor = absolutePath
		while (true) {
			try {
				return path.resolve(fsSync.realpathSync(ancestor), path.relative(ancestor, absolutePath))
			} catch {
				const parent = path.dirname(ancestor)
				if (parent === ancestor) return absolutePath
				ancestor = parent
			}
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
		if (this.rooIgnoreContent === undefined && this.otherRootIgnores.size === 0 && this.pendingRoots.size === 0) {
			return true
		}
		try {
			const absolutePath = path.resolve(this.cwd, filePath)

			// A file being created can still live under a symlinked directory.
			const realPath = this.resolveThroughExistingParent(absolutePath)

			// The target is canonical. Compare canonical roots too, or a workspace
			// opened through a symlink would bypass its own ignore rules.
			const root = Array.from(this.roots.keys())
				.map((root) => {
					try {
						return { root, canonical: fsSync.realpathSync(root) }
					} catch {
						return { root, canonical: root }
					}
				})
				.sort((a, b) => b.canonical.length - a.canonical.length)
				.find((candidate) => {
					const relative = path.relative(candidate.canonical, realPath)
					return (
						relative === "" ||
						(relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
					)
				})
			if (!root) return true
			if (this.pendingRoots.has(root.root)) return false
			const rule =
				root.root === this.cwd
					? this.rooIgnoreContent !== undefined && this.ignoreInstance
					: this.otherRootIgnores.get(root.root)?.instance
			return rule ? !rule.ignores(path.relative(root.canonical, realPath).toPosix()) : true
		} catch {
			// Allow access to files outside cwd or on errors (backward compatibility)
			return true
		}
	}

	/**
	 * Check if a terminal command should be allowed to execute based on file access patterns
	 * @param command - Terminal command to validate
	 * @returns path of file that is being accessed if it is being accessed, undefined if command is allowed
	 */
	validateCommand(command: string): string | undefined {
		// Always allow if no .rooignore exists
		if (this.rooIgnoreContent === undefined && this.otherRootIgnores.size === 0 && this.pendingRoots.size === 0) {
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
		for (const watchers of this.roots.values()) watchers.forEach((watcher) => watcher.dispose())
		this.roots.clear()
		this.latestLoad.clear()
		this.pendingRoots.clear()
	}

	/**
	 * Get formatted instructions about the .rooignore file for the LLM
	 * @returns Formatted instructions or undefined if .rooignore doesn't exist
	 */
	getInstructions(): string | undefined {
		if (!this.rooIgnoreContent && this.otherRootIgnores.size === 0) {
			return undefined
		}

		const rules = Array.from(this.roots.keys()).flatMap((root) => {
			const content = root === this.cwd ? this.rooIgnoreContent : this.otherRootIgnores.get(root)?.content
			return content ? [`## ${root}/.rooignore\n${content}\n.rooignore`] : []
		})
		return `# .rooignore\n\n(The following root-level rules identify files and directories that should not be accessed. When using list_files, you'll notice a ${LOCK_TEXT_SYMBOL} next to files that are blocked. Attempting to read them will fail.)\n\n${rules.join("\n\n")}`
	}
}
