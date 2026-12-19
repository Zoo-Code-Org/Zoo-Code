import * as path from "path";
import { SembleCLI } from "./semble-cli";
import { downloadSemble, isSembleSupportedPlatform, SEMBLE_VERSION } from "./semble-downloader";
import { SEMBLE_DEFAULTS } from "./types";
import { TelemetryService } from "@roo-code/telemetry";
import { TelemetryEventName } from "@roo-code/types";
import { t } from "../../../i18n";
/**
 * Orchestrates code search via the semble CLI.
 *
 * Semble indexes on-the-fly with each search call — there is no separate
 * "indexing" step. The provider automatically downloads the semble binary
 * on first use, then delegates search queries to `semble search`.
 *
 * When `embedderProvider === "semble"`, the CodeIndexManager delegates
 * to this provider instead of the ServiceFactory → orchestrator pipeline.
 */
export class SembleProvider {
    cli;
    workspacePath;
    config;
    stateManager;
    context;
    _state = "Standby";
    _isInitialized = false;
    _initPromise;
    constructor(workspacePath, context, stateManager, options) {
        this.workspacePath = workspacePath;
        this.context = context;
        this.stateManager = stateManager;
        this.config = {
            topK: options?.topK ?? SEMBLE_DEFAULTS.DEFAULT_TOP_K,
            content: options?.content ?? SEMBLE_DEFAULTS.DEFAULT_CONTENT,
        };
    }
    get state() {
        return this._state;
    }
    /**
     * Initializes the provider: downloads semble, then validates it works.
     * Uses an _initPromise to prevent concurrent initialization races.
     */
    async initialize() {
        if (this._isInitialized) {
            return;
        }
        // If initialization is already in progress, wait for it
        if (this._initPromise) {
            return this._initPromise;
        }
        this._initPromise = this._doInitialize();
        try {
            await this._initPromise;
        }
        finally {
            this._initPromise = undefined;
        }
    }
    /**
     * Internal initialization logic, called only once via _initPromise guard.
     */
    async _doInitialize() {
        // Check platform support
        if (!isSembleSupportedPlatform()) {
            this._state = "Error";
            this.stateManager.setSystemState("Error", t("embeddings:semble.unsupportedPlatform", { platform: process.platform, arch: process.arch }));
            console.error(`[SembleProvider] Unsupported platform: ${process.platform}-${process.arch}`);
            return;
        }
        // Download semble binary
        try {
            this.stateManager.setSystemState("Indexing", t("embeddings:semble.downloadingBinary"));
            const storageDir = this.context.globalStorageUri.fsPath;
            const binaryPath = await downloadSemble(storageDir);
            if (!binaryPath) {
                throw new Error("Download returned no path");
            }
            this.cli = new SembleCLI(binaryPath);
        }
        catch (error) {
            this._state = "Error";
            this.stateManager.setSystemState("Error", t("embeddings:semble.downloadFailed", { errorMessage: error?.message || error }));
            console.error("[SembleProvider] Download failed:", error?.message || error);
            return;
        }
        // Verify the binary works
        const checkResult = await this.cli.checkInstalled();
        if (!checkResult.installed) {
            const errorMsg = checkResult.error || "Semble binary is not functional";
            this._state = "Error";
            this.stateManager.setSystemState("Error", t("embeddings:semble.checkFailed", { errorMessage: errorMsg }));
            console.error("[SembleProvider] Semble check failed:", errorMsg);
            return;
        }
        console.log("[SembleProvider] Semble found and ready.");
        // Semble indexes on-the-fly, so we mark as "Indexed" (ready for search).
        // The version is included in the status message so the UI (CodeIndexPopover)
        // surfaces which semble release is active.
        this._state = "Indexed";
        this.stateManager.setSystemState("Indexed", t("embeddings:semble.ready", { version: SEMBLE_VERSION }));
        this._isInitialized = true;
    }
    /**
     * Starts indexing. Since semble indexes on-the-fly with each search,
     * this just validates the installation and marks as ready.
     */
    async startIndexing() {
        if (!this._isInitialized) {
            await this.initialize();
        }
        if (this._state === "Error") {
            return;
        }
        // Semble indexes on-the-fly — no separate indexing step needed.
        // Mark as indexed/ready.
        this._state = "Indexed";
        this.stateManager.setSystemState("Indexed", t("embeddings:semble.ready", { version: SEMBLE_VERSION }));
    }
    /**
     * Stops indexing (no-op — semble has no background indexing process).
     */
    stopIndexing() {
        // No-op: semble indexes on-the-fly per search call
    }
    /**
     * Searches the codebase using `semble search`.
     *
     * Always searches the full workspace root to avoid creating separate
     * Semble cache directories for each subdirectory. When directoryPrefix
     * is provided, results are filtered post-search to only include files
     * within that directory.
     */
    async searchIndex(query, directoryPrefix) {
        if (!this._isInitialized) {
            console.warn("[SembleProvider] searchIndex called before initialization");
            return [];
        }
        if (this._state === "Error") {
            return [];
        }
        try {
            // Always search the full workspace to maintain a single Semble cache.
            // Semble creates a separate cache directory per path (SHA-256 of the
            // resolved absolute path), so passing subdirectories would create
            // redundant indexes and waste disk space.
            console.log(`[SembleProvider] Searching in ${this.workspacePath}`);
            const results = await this.cli.search(query, this.workspacePath, {
                topK: this.config.topK,
                content: this.config.content,
            });
            // Semble returns file paths relative to the search path (workspace root).
            // We join against workspacePath to produce correct absolute paths.
            let converted = this._convertResults(results, this.workspacePath);
            // Filter results to the requested directory prefix, if any.
            if (directoryPrefix) {
                const normalizedPrefix = path.join(this.workspacePath, directoryPrefix).replace(/\\/g, "/");
                converted = converted.filter((r) => {
                    const filePath = (r.payload?.filePath ?? "").replace(/\\/g, "/");
                    return filePath.startsWith(normalizedPrefix + "/") || filePath === normalizedPrefix;
                });
                console.log(`[SembleProvider] Filtered to "${directoryPrefix}": ${converted.length} of ${results.length} results`);
            }
            console.log(`[SembleProvider] Search returned ${converted.length} results (raw: ${results.length}). Sample path: ${converted[0]?.payload?.filePath ?? "none"}`);
            return converted;
        }
        catch (error) {
            const errorMessage = error?.message || String(error);
            console.error("[SembleProvider] Search failed:", errorMessage);
            TelemetryService.instance.captureEvent(TelemetryEventName.CODE_INDEX_ERROR, {
                error: errorMessage,
                stack: error instanceof Error ? error.stack : undefined,
                location: "SembleProvider.searchIndex",
            });
            return [];
        }
    }
    /**
     * Clears index data. Semble manages its own cache at ~/Library/Caches/semble/
     * (or equivalent per-platform). This resets the provider state but does not
     * delete semble's on-disk cache — use `semble clear-cache` for that.
     */
    async clearIndexData() {
        this._state = "Standby";
        this.stateManager.setSystemState("Standby", t("embeddings:semble.providerReset"));
    }
    /**
     * Disposes resources.
     */
    dispose() {
        this._isInitialized = false;
    }
    // --- Private Helpers ---
    /**
     * Converts Semble CLI results to Zoo's VectorStoreSearchResult format.
     *
     * Semble v0.4.0+ returns results in a flat format (no `chunk` wrapper):
     *   { file_path, start_line, end_line, score, content }
     *
     * Note: semble returns file paths relative to the path it was invoked with.
     * We join against `basePath` (the actual path passed to semble) to produce
     * correct absolute paths for the rest of the pipeline.
     * Results with missing file paths or paths that escape the workspace are excluded.
     */
    _convertResults(results, basePath) {
        // Resolve basePath to an absolute canonical form for the traversal check.
        const resolvedBase = path.resolve(basePath).replace(/\\/g, "/");
        const converted = [];
        for (const [index, r] of results.entries()) {
            if (!r.file_path) {
                continue;
            }
            // Use path.join for the displayed path (preserves basePath format).
            const filePath = path.join(basePath, r.file_path).replace(/\\/g, "/");
            // Use path.resolve to normalize any ../ for the security check.
            const resolvedFilePath = path.resolve(basePath, r.file_path).replace(/\\/g, "/");
            // Guard against path traversal: reject file paths that resolve outside the workspace
            if (!resolvedFilePath.startsWith(resolvedBase + "/") && resolvedFilePath !== resolvedBase) {
                continue;
            }
            converted.push({
                id: `semble-${index}`,
                score: r.score,
                payload: {
                    filePath,
                    codeChunk: r.content ?? "",
                    startLine: r.start_line ?? 0,
                    endLine: r.end_line ?? 0,
                },
            });
        }
        return converted;
    }
}
//# sourceMappingURL=provider.js.map