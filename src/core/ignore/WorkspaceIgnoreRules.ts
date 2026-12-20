import path from "path"
import fs from "fs/promises"
import ignore, { Ignore } from "ignore"
import * as vscode from "vscode"
import delay from "delay"
import { getErrorCode } from "../../utils/errorCode"
import { t } from "../../i18n"
import { isResolvedPathInRoot, tryResolveWorkspaceTarget } from "../../utils/pathUtils"

const INITIAL_RETRY_DELAYS_MS = [100, 250, 500]
const FAILED_ROOT_RETRY_INTERVAL_MS = 1500
const ROOT_WARNING_INTERVAL_MS = 60_000
const recentRootWarnings = new Map<string, number>()

type RuleRead = { abort: AbortController; directory?: string; done?: Promise<void> }

type RootRules = {
	watchers: vscode.Disposable[]
	// undefined means rules are unavailable, null means the file is absent.
	rules?: Ignore | null
	retryAt?: number
	canonicalRoot?: string
	hasContent?: boolean
	load?: RuleRead
}

export class WorkspaceIgnoreRules {
	private readonly roots = new Map<string, RootRules>()
	private readonly workspaceListener: vscode.Disposable
	private disposed = false

	constructor(private readonly cwd: string) {
		this.reconcileRoots()
		this.workspaceListener = vscode.workspace.onDidChangeWorkspaceFolders(() => {
			if (!this.disposed) this.reconcileRoots().forEach((root) => void this.loadRooIgnore(root))
		})
	}

	async initialize(): Promise<void> {
		await Promise.all(Array.from(this.roots, ([root, state]) => state.load?.done ?? this.loadRooIgnore(root)))
	}

	private reconcileRoots(): string[] {
		const folders = vscode.workspace.workspaceFolders ?? []
		const current = new Map(folders.map(({ uri }) => [path.resolve(uri.fsPath), uri.fsPath]))
		current.set(path.resolve(this.cwd), this.cwd)
		for (const [root, state] of this.roots) {
			if (current.get(path.resolve(root)) === root) continue
			this.removeRoot(root, state)
		}

		const added = []
		for (const root of current.values()) {
			if (this.roots.has(root)) continue
			const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, ".rooignore"))
			const reload = () => void this.loadRooIgnore(root)
			this.roots.set(root, {
				watchers: [
					watcher,
					watcher.onDidChange(reload),
					watcher.onDidCreate(reload),
					watcher.onDidDelete(reload),
				],
			})
			added.push(root)
		}
		return added
	}

	private removeRoot(root: string, state: RootRules): void {
		this.roots.delete(root)
		state.load?.abort.abort()
		state.load = undefined
		state.watchers.forEach((watcher) => watcher.dispose())
	}

	private loadRooIgnore(root: string): Promise<void> | undefined {
		const state = this.roots.get(root)
		if (!state) return
		state.load?.abort.abort()
		// A create event invalidates a previous absence even before the new read completes.
		if (state.rules === null) state.rules = undefined
		const load: RuleRead = { abort: new AbortController() }
		state.load = load
		load.done = this.readRules(root, state, load).finally(() => {
			if (state.load === load) state.load = undefined
		})
		return load.done
	}

	private async readRules(root: string, state: RootRules, load: RuleRead): Promise<void> {
		const { signal } = load.abort
		try {
			// Read from the resolved directory so retargeting the link cannot change the source of this snapshot.
			const directory = await fs.realpath(root)
			signal.throwIfAborted()
			load.directory = directory
			const ignorePath = path.join(directory, ".rooignore")
			let content: string | undefined
			for (let attempt = 0; ; attempt++) {
				try {
					content = await fs.readFile(ignorePath, { encoding: "utf8", signal })
					break
				} catch (error) {
					if (getErrorCode(error) === "ENOENT") break
					const retryDelay = INITIAL_RETRY_DELAYS_MS[attempt]
					if (
						signal.aborted ||
						(state.rules !== undefined && state.canonicalRoot === directory) ||
						retryDelay === undefined
					)
						throw error
					await delay(retryDelay, { signal })
				}
			}
			if (signal.aborted) return
			state.rules = content === undefined ? null : ignore().add(content).add(".rooignore")
			state.hasContent = Boolean(content)
			state.canonicalRoot = directory
			state.retryAt = undefined
		} catch (error) {
			if (signal.aborted) return
			console.error("Unexpected error loading .rooignore:", error)
			const pending = state.rules === undefined || state.canonicalRoot !== load.directory
			if (state.retryAt === undefined) this.warnAboutUnreadableRules(root, pending)
			state.retryAt = Date.now() + FAILED_ROOT_RETRY_INTERVAL_MS
		}
	}

	private warnAboutUnreadableRules(root: string, pending: boolean): void {
		const now = Date.now()
		for (const [key, until] of recentRootWarnings) {
			if (until <= now) recentRootWarnings.delete(key)
		}
		const key = path.resolve(root)
		if (recentRootWarnings.has(key)) return
		recentRootWarnings.set(key, now + ROOT_WARNING_INTERVAL_MS)
		void vscode.window.showWarningMessage(
			t(pending ? "common:errors.rooignore_unavailable" : "common:errors.rooignore_stale", { root }),
		)
	}

	private containsNamedPath(root: string, lexical: string, directory: string | undefined): boolean {
		if (isResolvedPathInRoot(root, lexical)) return true
		if (process.platform !== "win32" || !isResolvedPathInRoot(root.toLowerCase(), lexical.toLowerCase())) {
			return false
		}

		// Casing selects a candidate only. Resolve the spelling of the root prefix, not
		// the full path: a link below it still needs the named root's ignore rules.
		const prefix = lexical.slice(0, path.resolve(root).length)
		const resolvedPrefix = tryResolveWorkspaceTarget(prefix)
		return (
			directory === undefined ||
			resolvedPrefix === undefined ||
			(isResolvedPathInRoot(directory, resolvedPrefix) && isResolvedPathInRoot(resolvedPrefix, directory))
		)
	}

	private refreshRules(root: string, state: RootRules, canonical: string | undefined): void {
		if (canonical && state.load?.directory && state.load.directory !== canonical) {
			void this.loadRooIgnore(root)
		} else if (
			!state.load &&
			(state.retryAt !== undefined ? Date.now() >= state.retryAt : canonical !== state.canonicalRoot)
		) {
			void this.loadRooIgnore(root)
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

		const lexical = path.resolve(this.cwd, filePath)
		const target = tryResolveWorkspaceTarget(lexical)
		if (target === undefined) return false

		for (const [root, state] of this.roots) {
			const canonical = tryResolveWorkspaceTarget(root)
			const knownDirectory = canonical ?? state.canonicalRoot
			const lexicalMatch = this.containsNamedPath(root, lexical, knownDirectory)
			const canonicalMatch = knownDirectory !== undefined && isResolvedPathInRoot(knownDirectory, target)
			if (!lexicalMatch && !canonicalMatch) continue

			this.refreshRules(root, state, canonical)
			if (canonical === undefined || canonical !== state.canonicalRoot || state.rules === undefined) return false
			if (state.rules === null) continue

			const lexicalRelative = lexicalMatch ? path.relative(root, lexical) : ""
			const canonicalRelative = canonicalMatch ? path.relative(canonical, target) : ""
			if (
				[lexicalRelative, canonicalRelative].some(
					(relative) => relative && state.rules?.ignores(relative.toPosix()),
				)
			) {
				return false
			}
		}
		return true
	}

	/**
	 * Clean up resources when the controller is no longer needed
	 */
	dispose(): void {
		if (this.disposed) return
		this.disposed = true
		this.workspaceListener.dispose()
		for (const [root, state] of this.roots) this.removeRoot(root, state)
	}

	// Keep the terminal command scanner scoped to the task directory.
	getTaskCommandRules(): Ignore | null | undefined {
		const state = this.roots.get(this.cwd)
		if (!state) return undefined

		const canonical = tryResolveWorkspaceTarget(this.cwd)
		this.refreshRules(this.cwd, state, canonical)
		if (canonical === undefined || canonical !== state.canonicalRoot || state.rules === undefined) return undefined
		return state.hasContent ? state.rules : null
	}

	hasRules(): boolean {
		return [...this.roots.values()].some((state) => state.rules !== null)
	}
}
