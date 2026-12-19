import path from "path"
import fs from "fs/promises"
import ignore, { Ignore } from "ignore"
import * as vscode from "vscode"
import delay from "delay"
import { getErrorCode } from "../../utils/errorCode"
import { t } from "../../i18n"
import { tryResolveWorkspaceTarget } from "../../utils/pathUtils"

const INITIAL_RETRY_DELAYS_MS = [100, 250, 500]
const FAILED_ROOT_RETRY_INTERVAL_MS = 1500
const ROOT_WARNING_INTERVAL_MS = 60_000
const recentRootWarnings = new Map<string, number>()

type RootRules = {
	watchers: vscode.Disposable[]
	// undefined means rules are unavailable, null means the file is absent.
	rules?: Ignore | null
	retryAt?: number
	canonicalRoot?: string
	load?: { ready: Promise<void>; settle: () => void }
}

export class WorkspaceIgnoreRules {
	private readonly roots = new Map<string, RootRules>()
	private readonly workspaceListener: vscode.Disposable
	private disposed = false

	constructor(private readonly cwd: string) {
		this.reconcileRoots()
		this.workspaceListener = vscode.workspace.onDidChangeWorkspaceFolders(() => {
			if (!this.disposed) this.reconcileRoots().forEach((root) => this.loadRooIgnore(root))
		})
	}

	async initialize(): Promise<void> {
		await Promise.all(
			Array.from(this.roots, async ([root, state]) => {
				if (!state.load) this.loadRooIgnore(root)
				while (state.load) await state.load.ready
			}),
		)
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
			const reload = () => this.loadRooIgnore(root)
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
		state.load?.settle()
		state.load = undefined
		state.watchers.forEach((watcher) => watcher.dispose())
	}

	private loadRooIgnore(root: string): void {
		const state = this.roots.get(root)
		if (!state) return
		state.load?.settle()
		// A create event can invalidate the prior conclusion that no rules exist.
		if (state.rules === null) state.rules = undefined
		let settle!: () => void
		const ready = new Promise<void>((resolve) => {
			settle = resolve
		})
		const load = (state.load = { ready, settle })
		const isCurrent = () => this.roots.get(root) === state && state.load === load
		void this.readRules(root, state, isCurrent).finally(() => {
			if (isCurrent()) state.load = undefined
			settle()
		})
	}

	private async readRules(root: string, state: RootRules, isCurrent: () => boolean): Promise<void> {
		const ignorePath = path.join(root, ".rooignore")
		try {
			let content: string | undefined
			for (let attempt = 0; isCurrent(); attempt++) {
				try {
					content = await fs.readFile(ignorePath, "utf8")
					break
				} catch (error) {
					if (getErrorCode(error) === "ENOENT") break
					const retryDelay = INITIAL_RETRY_DELAYS_MS[attempt]
					if (state.rules !== undefined || retryDelay === undefined) throw error
					await delay(retryDelay)
				}
			}
			if (!isCurrent()) return
			state.rules = content === undefined ? null : ignore().add(content).add(".rooignore")
			state.canonicalRoot = tryResolveWorkspaceTarget(root) ?? state.canonicalRoot
			state.retryAt = undefined
		} catch (error) {
			if (!isCurrent()) return
			console.error("Unexpected error loading .rooignore:", error)
			if (state.retryAt === undefined) this.warnAboutUnreadableRules(root, state.rules === undefined)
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

	private retryFailedRead(root: string, state: RootRules): void {
		if (state.retryAt !== undefined && Date.now() >= state.retryAt && !state.load) this.loadRooIgnore(root)
	}

	/**
	 * Check if a file should be accessible to the LLM
	 * Automatically resolves symlinks
	 * @param filePath - Path to check (relative to cwd)
	 * @returns true if file is accessible, false if ignored
	 */
	validateAccess(filePath: string): boolean {
		if (this.disposed) return false
		const active = [...this.roots].filter(([, state]) => state.rules !== null)
		if (active.length === 0) return true
		const lexical = path.resolve(this.cwd, filePath)
		const target = tryResolveWorkspaceTarget(lexical)
		if (target === undefined) return false

		for (const [root, state] of active) {
			const canonical = tryResolveWorkspaceTarget(root)
			// Keep the last known target so a failed resolution cannot widen access via an alias.
			if (canonical !== undefined) state.canonicalRoot = canonical
			const lexicalMatch = this.contains(root, lexical)
			const canonicalMatch = state.canonicalRoot !== undefined && this.contains(state.canonicalRoot, target)
			if (!lexicalMatch && !canonicalMatch) continue

			this.retryFailedRead(root, state)
			if (canonical === undefined || state.rules === undefined) return false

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

	hasRules(): boolean {
		return [...this.roots.values()].some((state) => state.rules !== null)
	}
}
