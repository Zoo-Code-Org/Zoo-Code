import path from "path"
import fs from "fs/promises"
import ignore, { Ignore } from "ignore"
import * as vscode from "vscode"
import delay from "delay"
import { getErrorCode } from "../../utils/errorCode"
import { t } from "../../i18n"
import { tryResolveWorkspaceTarget } from "../../utils/pathUtils"

export type FileAccess = "allowed" | "ignored" | "unavailable"

const MENTION_RULE_WAIT_MS = 1500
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

	private contains(parent: string, child: string): boolean {
		const relative = path.relative(parent, child)
		return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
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
		return this.checkAccess(filePath) === "allowed"
	}

	async validateMentionAccess(filePath: string): Promise<FileAccess> {
		const deadline = Date.now() + MENTION_RULE_WAIT_MS
		for (;;) {
			const reads: RuleRead[] = []
			const access = this.checkAccess(filePath, reads)
			const read = reads[0]
			const remaining = deadline - Date.now()
			if (!read?.done || remaining <= 0) return access
			const { signal } = read.abort
			let wake!: () => void
			const interrupted = new Promise<void>((resolve) => {
				wake = resolve
			})
			const timer = setTimeout(wake, remaining)
			signal.addEventListener("abort", wake, { once: true })
			try {
				await Promise.race([read.done, interrupted])
			} finally {
				clearTimeout(timer)
				signal.removeEventListener("abort", wake)
			}
		}
	}

	private checkAccess(filePath: string, reads?: RuleRead[]): FileAccess {
		if (this.disposed) return "unavailable"

		const lexical = path.resolve(this.cwd, filePath)
		const target = tryResolveWorkspaceTarget(lexical)
		if (target === undefined) return "unavailable"

		for (const [root, state] of this.roots) {
			const canonical = tryResolveWorkspaceTarget(root)
			const lexicalMatch = this.contains(root, lexical)
			const knownDirectory = canonical ?? state.canonicalRoot
			const canonicalMatch = knownDirectory !== undefined && this.contains(knownDirectory, target)
			if (!lexicalMatch && !canonicalMatch) continue

			this.refreshRules(root, state, canonical)
			if (canonical === undefined || canonical !== state.canonicalRoot || state.rules === undefined) {
				if (state.load) reads?.push(state.load)
				return "unavailable"
			}
			if (state.rules === null) continue

			const lexicalRelative = lexicalMatch ? path.relative(root, lexical) : ""
			const canonicalRelative = canonicalMatch ? path.relative(canonical, target) : ""
			if (
				[lexicalRelative, canonicalRelative].some(
					(relative) => relative && state.rules?.ignores(relative.toPosix()),
				)
			) {
				return "ignored"
			}
		}
		return "allowed"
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

	hasRules(): boolean {
		return [...this.roots.values()].some((state) => state.rules !== null)
	}
}
