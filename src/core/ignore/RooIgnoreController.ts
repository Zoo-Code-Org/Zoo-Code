import path from "path"
import fs from "fs/promises"
import fsSync from "fs"
import ignore, { Ignore } from "ignore"
import * as vscode from "vscode"
import delay from "delay"
import { getErrorCode } from "../../utils/errorCode"
import { t } from "../../i18n"

const INITIAL_RETRY_DELAYS_MS = [100, 250, 500]
const FAILED_ROOT_RETRY_INTERVAL_MS = 1500
const ROOT_WARNING_INTERVAL_MS = 60_000
const recentRootWarnings = new Map<string, number>()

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
	private readonly failedRoots = new Map<string, number>()
	private readonly latestLoad = new Map<string, object>()
	private disposables: vscode.Disposable[] = []
	private disposed = false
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
			this.failedRoots.delete(root)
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
			for (let attempt = 0; ; attempt++) {
				if (this.latestLoad.get(root) !== load) return
				try {
					content = await fs.readFile(ignorePath, "utf8")
					break
				} catch (error) {
					if (getErrorCode(error) === "ENOENT") break
					const retryDelay = INITIAL_RETRY_DELAYS_MS[attempt]
					if (!this.pendingRoots.has(root) || retryDelay === undefined) throw error
					await delay(retryDelay)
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
			this.failedRoots.delete(root)
		} catch (error) {
			if (this.latestLoad.get(root) === load) {
				console.error("Unexpected error loading .rooignore:", error)
				const hasKnownRules =
					root === this.cwd ? this.rooIgnoreContent !== undefined : this.otherRootIgnores.has(root)
				const alreadyReported = this.failedRoots.has(root)
				this.failedRoots.set(root, Date.now() + FAILED_ROOT_RETRY_INTERVAL_MS)
				if (!hasKnownRules) this.pendingRoots.add(root)
				if (!alreadyReported) this.warnAboutUnreadableRules(root, hasKnownRules)
			}
		}
	}

	private warnAboutUnreadableRules(root: string, hasKnownRules: boolean): void {
		const now = Date.now()
		for (const [key, until] of recentRootWarnings) {
			if (until <= now) recentRootWarnings.delete(key)
		}
		const key = this.resolveThroughExistingParent(path.resolve(root))
		if (recentRootWarnings.has(key)) return
		recentRootWarnings.set(key, now + ROOT_WARNING_INTERVAL_MS)
		void vscode.window.showWarningMessage(
			hasKnownRules
				? t("common:errors.rooignore_stale", { root })
				: t("common:errors.rooignore_unavailable", { root }),
		)
	}

	/** A failed initial rule read is different from an empty or missing .rooignore. */
	hasUnloadedRulesForDirectory(directory: string): boolean {
		if (this.disposed) return true
		if (this.pendingRoots.size === 0) return false
		const target = this.resolveThroughExistingParent(path.resolve(this.cwd, directory))
		const contains = (parent: string, child: string) => {
			const relative = path.relative(parent, child)
			return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
		}
		for (const root of this.pendingRoots) {
			const canonicalRoot = this.resolveThroughExistingParent(path.resolve(root))
			if (contains(canonicalRoot, target) || contains(target, canonicalRoot)) return true
		}
		return false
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
		if (this.disposed) return false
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
			for (const root of this.roots.keys()) {
				const pending = this.pendingRoots.has(root)
				const rule =
					root === this.cwd
						? this.rooIgnoreContent !== undefined && this.ignoreInstance
						: this.otherRootIgnores.get(root)?.instance
				if (!pending && !rule) continue
				let canonical = root
				try {
					canonical = fsSync.realpathSync(root)
				} catch {
					// A root can disappear before the workspace change event arrives.
				}
				const relative = path.relative(canonical, realPath)
				if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue
				const retryAfter = this.failedRoots.get(root)
				if (retryAfter !== undefined && Date.now() >= retryAfter) {
					this.failedRoots.set(root, Infinity)
					void this.loadRooIgnore(root)
				}
				if (pending) return false
				if (relative && rule && rule.ignores(relative.toPosix())) return false
			}
			return true
		} catch {
			// Allow access to files outside cwd or on errors (backward compatibility)
			return true
		}
	}

	/**
	 * Check if a terminal command should be allowed to execute based on file access patterns
	 * @param command - Terminal command to validate
	 * @param workingDirectory - Directory where the command will run
	 * @returns path of file that is being accessed if it is being accessed, undefined if command is allowed
	 */
	validateCommand(command: string, workingDirectory = this.cwd): string | undefined {
		if (this.disposed) return command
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
				// Keep absolute paths, including drive letters and POSIX paths.
				if (arg.startsWith("-") || (arg.includes(":") && !path.isAbsolute(arg))) {
					continue
				}
				// Validate file access
				if (!this.validateAccess(path.resolve(workingDirectory, arg))) {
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
		if (this.disposed) return
		this.disposed = true
		this.disposables.forEach((d) => d.dispose())
		this.disposables = []
		for (const watchers of this.roots.values()) watchers.forEach((watcher) => watcher.dispose())
		this.roots.clear()
		this.latestLoad.clear()
		this.pendingRoots.clear()
		this.failedRoots.clear()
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
