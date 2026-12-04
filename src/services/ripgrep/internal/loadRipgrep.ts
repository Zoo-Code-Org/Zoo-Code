/**
 * Loads `@vscode/ripgrep` via CommonJS `require()`. Lives in its own
 * module so unit tests can `vi.mock` the wrapper — vitest's mock registry
 * hooks the import graph, not Node's native CJS resolver, and
 * `@vscode/ripgrep` resolves through the latter at test time because it's
 * a real devDep installed in `node_modules`.
 *
 * On require failure returns `{ loadError }` so the diagnostic can surface
 * the actual error message instead of dropping it.
 */
export type LoadRipgrepResult = { rgPath?: string; loadError?: string }

/**
 * Rewrites a path pointing inside `node_modules.asar` to its unpacked
 * sibling directory. Uses a path-separator lookahead instead of `\b` —
 * `\b` matches at the `r`/`.` boundary inside `node_modules.asar.unpacked`
 * too, producing a double `.unpacked.unpacked`.
 */
export function toAsarUnpackedPath(rgPath: string): string {
	return rgPath.replace(/node_modules\.asar(?=[\\/])/, "node_modules.asar.unpacked")
}

export function loadRipgrep(): LoadRipgrepResult | undefined {
	try {
		return require("@vscode/ripgrep") as LoadRipgrepResult
	} catch (error) {
		return {
			loadError: error instanceof Error ? error.message : String(error),
		}
	}
}
