import * as vscode from "vscode";
import * as path from "path";
import { CodeIndexScanExecutor } from "./code-index-scan-executor";
import { TelemetryService } from "@roo-code/telemetry";
import { TelemetryEventName } from "@roo-code/types";
import { t } from "../../i18n";
/**
 * Manages the code indexing workflow, coordinating between different services and managers.
 */
export class CodeIndexOrchestrator {
    configManager;
    stateManager;
    cacheManager;
    vectorStore;
    fileWatcher;
    _fileWatcherSubscriptions = [];
    _isProcessing = false;
    _abortController = null;
    scanExecutor;
    constructor(configManager, stateManager, workspacePath, cacheManager, vectorStore, scanner, fileWatcher) {
        this.configManager = configManager;
        this.stateManager = stateManager;
        this.cacheManager = cacheManager;
        this.vectorStore = vectorStore;
        this.fileWatcher = fileWatcher;
        this.scanExecutor = new CodeIndexScanExecutor(workspacePath, scanner, vectorStore, stateManager);
    }
    /**
     * Starts the file watcher if not already running.
     */
    async _startWatcher() {
        if (!this.configManager.isFeatureConfigured) {
            throw new Error("Cannot start watcher: Service not configured.");
        }
        this.stateManager.setSystemState("Indexing", "Initializing file watcher...");
        try {
            await this.fileWatcher.initialize();
            let circuitBreakerOpen = false;
            this._fileWatcherSubscriptions = [
                this.fileWatcher.onDidStartBatchProcessing((_filePaths) => { }),
                this.fileWatcher.onBatchProgressUpdate(({ processedInBatch, totalInBatch, currentFile }) => {
                    // Final progress can arrive after the trip summary. Keep the failure visible.
                    if (circuitBreakerOpen)
                        return;
                    if (totalInBatch > 0 && this.stateManager.state !== "Indexing") {
                        this.stateManager.setSystemState("Indexing", "Processing file changes...");
                    }
                    this.stateManager.reportFileQueueProgress(processedInBatch, totalInBatch, currentFile ? path.basename(currentFile) : undefined);
                    if (processedInBatch === totalInBatch) {
                        // Covers (N/N) and (0/0)
                        if (totalInBatch > 0) {
                            // Batch with items completed
                            this.stateManager.setSystemState("Indexed", "File changes processed. Index up-to-date.");
                        }
                        else {
                            if (this.stateManager.state === "Indexing") {
                                // Only transition if it was "Indexing"
                                this.stateManager.setSystemState("Indexed", "Index up-to-date. File queue empty.");
                            }
                        }
                    }
                }),
                this.fileWatcher.onDidFinishBatchProcessing((summary) => {
                    if (summary.circuitBreakerOpen) {
                        circuitBreakerOpen = true;
                        this.stateManager.setSystemState("Error", "File watching stopped after repeated indexing failures. Check the embedder or vector store configuration, then restart indexing.");
                    }
                    if (summary.batchError) {
                        console.error(`[CodeIndexOrchestrator] Batch processing failed:`, summary.batchError);
                    }
                }),
            ];
        }
        catch (error) {
            console.error("[CodeIndexOrchestrator] Failed to start file watcher:", error);
            TelemetryService.instance.captureEvent(TelemetryEventName.CODE_INDEX_ERROR, {
                error: error instanceof Error ? error.message : String(error),
                stack: error instanceof Error ? error.stack : undefined,
                location: "_startWatcher",
            });
            throw error;
        }
    }
    /**
     * Updates the status of a file in the state manager.
     */
    /**
     * Initiates the indexing process (initial scan and starts watcher).
     */
    async startIndexing() {
        // Check if workspace is available first
        if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
            this.stateManager.setSystemState("Error", t("embeddings:orchestrator.indexingRequiresWorkspace"));
            console.warn("[CodeIndexOrchestrator] Start rejected: No workspace folder open.");
            return;
        }
        if (!this.configManager.isFeatureConfigured) {
            this.stateManager.setSystemState("Standby", "Missing configuration. Save your settings to start indexing.");
            console.warn("[CodeIndexOrchestrator] Start rejected: Missing configuration.");
            return;
        }
        if (this._isProcessing ||
            (this.stateManager.state !== "Standby" &&
                this.stateManager.state !== "Error" &&
                this.stateManager.state !== "Indexed")) {
            console.warn(`[CodeIndexOrchestrator] Start rejected: Already processing or in state ${this.stateManager.state}.`);
            return;
        }
        this._isProcessing = true;
        this._abortController = new AbortController();
        const signal = this._abortController.signal;
        this.stateManager.setSystemState("Indexing", "Initializing services...");
        // Only clean up collections created by this run; existing data must survive failed retries.
        let clearIndexOnError = false;
        try {
            const collectionCreated = await this.vectorStore.initialize();
            clearIndexOnError = collectionCreated;
            if (collectionCreated) {
                await this.cacheManager.clearCacheFile();
            }
            // Check if the collection already has indexed data
            // If it does, we can skip the full scan and just start the watcher
            const hasExistingData = await this.vectorStore.hasIndexedData();
            if (hasExistingData && !collectionCreated) {
                if (!(await this.scanExecutor.runIncrementalScan(signal))) {
                    await this.cacheManager.flush();
                    this.stopWatcher();
                    this.stateManager.setSystemState("Standby", t("embeddings:orchestrator.indexingStopped"));
                    return;
                }
                await this._startWatcher();
                // Mark indexing as complete after successful incremental scan
                await this.vectorStore.markIndexingComplete();
                this.stateManager.setSystemState("Indexed", t("embeddings:orchestrator.fileWatcherStarted"));
            }
            else {
                if (!(await this.scanExecutor.runFullScan(signal))) {
                    await this.cacheManager.flush();
                    this.stopWatcher();
                    this.stateManager.setSystemState("Standby", t("embeddings:orchestrator.indexingStopped"));
                    return;
                }
                await this._startWatcher();
                // Mark indexing as complete after successful full scan
                await this.vectorStore.markIndexingComplete();
                this.stateManager.setSystemState("Indexed", t("embeddings:orchestrator.fileWatcherStarted"));
            }
        }
        catch (error) {
            // Handle abort gracefully — not an error, just a user-initiated stop
            if (error?.name === "AbortError" || signal.aborted) {
                console.log("[CodeIndexOrchestrator] Indexing aborted by user.");
                await this.cacheManager.flush();
                this.stopWatcher();
                this.stateManager.setSystemState("Standby", t("embeddings:orchestrator.indexingStopped"));
                return;
            }
            console.error("[CodeIndexOrchestrator] Error during indexing:", error);
            // Scanner/provider errors and stacks may contain local paths or other private data.
            // Keep details local; send only a fixed failure category across the telemetry boundary.
            TelemetryService.instance.captureEvent(TelemetryEventName.CODE_INDEX_ERROR, {
                error: "Indexing failed",
                location: "startIndexing",
            });
            if (clearIndexOnError) {
                try {
                    await this.vectorStore.clearCollection();
                }
                catch (cleanupError) {
                    console.error("[CodeIndexOrchestrator] Failed to clean up after error:", cleanupError);
                    TelemetryService.instance.captureEvent(TelemetryEventName.CODE_INDEX_ERROR, {
                        error: "Index cleanup failed",
                        location: "startIndexing.cleanup",
                    });
                }
                // Indexing started but failed mid-way - clear cache to avoid cache-Qdrant mismatch
                await this.cacheManager.clearCacheFile();
                console.log("[CodeIndexOrchestrator] Indexing failed after starting. Clearing cache to avoid inconsistency.");
            }
            else {
                console.log("[CodeIndexOrchestrator] Preserving existing index and cache for a retry.");
            }
            this.stateManager.setSystemState("Error", t("embeddings:orchestrator.failedDuringInitialScan", {
                errorMessage: error.message || t("embeddings:orchestrator.unknownError"),
            }));
            this.stopWatcher();
        }
        finally {
            this._isProcessing = false;
            this._abortController = null;
        }
    }
    /**
     * Stops any in-progress indexing by aborting the scan and stopping the file watcher.
     */
    stopIndexing() {
        if (this._abortController) {
            this.stateManager.setSystemState("Stopping", t("embeddings:orchestrator.indexingStoppedPartial"));
            this._abortController.abort();
            this._abortController = null;
        }
        this.stopWatcher();
    }
    /**
     * Stops the file watcher and cleans up resources.
     */
    stopWatcher() {
        this.fileWatcher.dispose();
        this._fileWatcherSubscriptions.forEach((sub) => sub.dispose());
        this._fileWatcherSubscriptions = [];
        if (this.stateManager.state !== "Error" && this.stateManager.state !== "Stopping") {
            this.stateManager.setSystemState("Standby", t("embeddings:orchestrator.fileWatcherStopped"));
        }
        this._isProcessing = false;
    }
    /**
     * Clears all index data by stopping the watcher, clearing the vector store,
     * and resetting the cache file.
     */
    async clearIndexData() {
        this._isProcessing = true;
        try {
            await this.stopWatcher();
            try {
                if (this.configManager.isFeatureConfigured) {
                    await this.vectorStore.deleteCollection();
                }
                else {
                    console.warn("[CodeIndexOrchestrator] Service not configured, skipping vector collection clear.");
                }
            }
            catch (error) {
                console.error("[CodeIndexOrchestrator] Failed to clear vector collection:", error);
                TelemetryService.instance.captureEvent(TelemetryEventName.CODE_INDEX_ERROR, {
                    error: error instanceof Error ? error.message : String(error),
                    stack: error instanceof Error ? error.stack : undefined,
                    location: "clearIndexData",
                });
                this.stateManager.setSystemState("Error", `Failed to clear vector collection: ${error.message}`);
            }
            await this.cacheManager.clearCacheFile();
            if (this.stateManager.state !== "Error") {
                this.stateManager.setSystemState("Standby", "Index data cleared successfully.");
            }
        }
        finally {
            this._isProcessing = false;
        }
    }
    /**
     * Gets the current state of the indexing system.
     */
    get state() {
        return this.stateManager.state;
    }
}
//# sourceMappingURL=orchestrator.js.map