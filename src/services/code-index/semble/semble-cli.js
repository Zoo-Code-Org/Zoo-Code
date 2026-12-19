import { spawn } from "child_process";
import { SEMBLE_DEFAULTS } from "./types";
/**
 * Wraps the `semble` CLI for programmatic access.
 *
 * The semble binary is automatically downloaded on enablement via semble-downloader.ts.
 *
 * All methods spawn the semble process via child_process.spawn with array
 * arguments (no shell) to prevent shell injection.
 *
 * Semble CLI (v0.4.0+) subcommands:
 *   search <query> [path]             — search a codebase
 *   find-related <file> <line> [path] — find similar code
 *   clear [all|index|savings]         — clear cached indexes/savings
 *   install / uninstall               — configure coding-agent integrations
 *   savings                            — show token stats
 *
 * Common flags:
 *   -k, --top-k N                      — number of results (default: 5)
 *   --content TYPE [TYPE ...]          — content types: code, docs, config, all
 *   --max-snippet-lines N              — lines of source per result (default: full chunk)
 */
export class SembleCLI {
    semblePath;
    constructor(semblePath) {
        this.semblePath = semblePath;
    }
    /**
     * Checks whether the semble binary is functional by running `semble --help`.
     */
    async checkInstalled() {
        try {
            await this._spawn(["--help"], { timeout: 10_000 });
            return { installed: true };
        }
        catch (error) {
            return {
                installed: false,
                error: error?.stderr?.trim() || error?.message || "Failed to run semble",
            };
        }
    }
    /**
     * Searches a codebase. Semble indexes on-the-fly during search.
     *
     * Usage: semble search <query> [path] [-k N] [--content TYPE [TYPE ...]]
     */
    async search(query, repoPath, options) {
        const topK = options?.topK ?? SEMBLE_DEFAULTS.DEFAULT_TOP_K;
        const args = ["search", query, repoPath, "-k", String(topK)];
        if (options?.content && options.content !== "code") {
            args.push("--content", options.content);
        }
        try {
            const { stdout } = await this._spawn(args, { timeout: 120_000 });
            return this._parseOutput(stdout);
        }
        catch (error) {
            const stderr = error?.stderr?.trim() || "";
            const message = error?.message || String(error);
            throw new Error(`Semble search failed: ${stderr || message}`);
        }
    }
    /**
     * Finds code similar to a known location.
     *
     * Usage: semble find-related <file_path> <line> [path] [-k N] [--content TYPE [TYPE ...]]
     */
    async findRelated(filePath, line, repoPath, options) {
        const topK = options?.topK ?? SEMBLE_DEFAULTS.DEFAULT_TOP_K;
        const args = ["find-related", filePath, String(line), repoPath, "-k", String(topK)];
        if (options?.content && options.content !== "code") {
            args.push("--content", options.content);
        }
        try {
            const { stdout } = await this._spawn(args, { timeout: 120_000 });
            return this._parseOutput(stdout);
        }
        catch (error) {
            const stderr = error?.stderr?.trim() || "";
            const message = error?.message || String(error);
            throw new Error(`Semble find-related failed: ${stderr || message}`);
        }
    }
    /**
     * Spawns the semble process and collects stdout/stderr.
     * Uses spawn without shell — args are passed as an array, no injection risk.
     * Caps stdout/stderr buffers at MAX_BUFFER_BYTES to prevent OOM in the extension host.
     * Kills the process and rejects if the cap is exceeded.
     */
    _spawn(args, options) {
        const MAX_BUFFER_BYTES = 10 * 1024 * 1024; // 10 MB
        return new Promise((resolve, reject) => {
            const child = spawn(this.semblePath, args, {
                shell: false,
                timeout: options.timeout,
                stdio: ["ignore", "pipe", "pipe"],
            });
            let stdout = "";
            let stderr = "";
            let stdoutBytes = 0;
            let stderrBytes = 0;
            let killed = false;
            child.stdout?.on("data", (data) => {
                stdoutBytes += data.length;
                if (stdoutBytes <= MAX_BUFFER_BYTES) {
                    stdout += data.toString();
                }
                else if (!killed) {
                    killed = true;
                    child.kill();
                    reject({
                        message: `stdout exceeded ${MAX_BUFFER_BYTES} bytes — process killed to protect extension host`,
                        stderr,
                    });
                }
            });
            child.stderr?.on("data", (data) => {
                stderrBytes += data.length;
                if (stderrBytes <= MAX_BUFFER_BYTES) {
                    stderr += data.toString();
                }
                else if (!killed) {
                    killed = true;
                    child.kill();
                    reject({
                        message: `stderr exceeded ${MAX_BUFFER_BYTES} bytes — process killed to protect extension host`,
                        stderr,
                    });
                }
            });
            child.on("error", (err) => {
                if (!killed) {
                    reject({ message: err.message, stderr });
                }
            });
            child.on("close", (code) => {
                if (killed) {
                    return; // already rejected
                }
                if (code === 0) {
                    resolve({ stdout, stderr });
                }
                else {
                    reject({ message: `Process exited with code ${code}`, stderr, stdout });
                }
            });
        });
    }
    /**
     * Parses semble CLI JSON output into structured results.
     *
     * Semble v0.4.0+ outputs JSON by default with a flat format (no `chunk`
     * wrapper — the chunk fields are top-level on each result entry):
     *   { "query": "...", "results": [{ "file_path": "...", "start_line": N, "end_line": M, "score": X, "content": "..." }] }
     *
     * If the query returns no results, semble outputs:
     *   { "error": "No results found." }
     */
    _parseOutput(stdout) {
        const trimmed = stdout.trim();
        if (!trimmed) {
            return [];
        }
        try {
            const parsed = JSON.parse(trimmed);
            // Handle error response: {"error": "No results found."}
            if (parsed.error) {
                return [];
            }
            // Handle successful response: {query, results: [{file_path, start_line, end_line, score, content}]}
            if (parsed.results && Array.isArray(parsed.results)) {
                return parsed.results;
            }
            // Fallback: if it's a flat array of result entries
            if (Array.isArray(parsed)) {
                return parsed;
            }
            return [];
        }
        catch {
            // Not JSON — this shouldn't happen with v0.4.0+ but handle gracefully
            console.warn("[SembleCLI] Unexpected non-JSON output from semble");
            return [];
        }
    }
}
//# sourceMappingURL=semble-cli.js.map