import * as vscode from "vscode"
import { ContextProxy } from "../../core/config/ContextProxy"
import { VectorStoreSearchResult } from "./interfaces"
import { IndexingState } from "./interfaces/manager"
import { CodeIndexConfigManager } from "./config-manager"
import type { CodeIndexStateManager } from "./state-manager"
import { CodeIndexServiceFactory } from "./service-factory"
import { CodeIndexSearchService } from "./search-service"
import { CodeIndexOrchestrator } from "./orchestrator"
import { CacheManager } from "./cache-manager"
import { SembleProvider } from "./semble"
import { RooIgnoreController } from "../../core/ignore/RooIgnoreController"
import fs from "fs/promises"
import ignore from "ignore"
import path from "path"
import { TelemetryService } from "@roo-code/telemetry"
import { TelemetryEventName } from "@roo-code/types"

export class CodeIndexManager {
	// Specialized class instances
	private _configManager: CodeIndexConfigManager | undefined
	private readonly _stateManager: CodeIndexStateManager
	private _serviceFactory: CodeIndexServiceFactory | undefined
	private _orchestrator: CodeIndexOrchestrator | undefined
	private _rooIgnoreController?: RooIgnoreController
	private _searchService: CodeIndexSearchService | undefined
	private _cacheManager: CacheManager | undefined
	private _cacheInitialization?: Promise<void>
	private _sembleProvider: SembleProvider | undefined

	// Flag to prevent race conditions during error recovery
	private _isRecoveringFromError = false
	private _disposed = false
	private _serviceGeneration = 0
	private _requestedConfigRevision = 0
	private _installedConfigRevision = 0

	private readonly workspacePath: string
	private readonly _folderUri: vscode.Uri
	private readonly context: vscode.ExtensionContext

	/** @internal — construct only via {@link CodeIndexManagerRegistry} */
	public constructor(
		workspacePath: string,
		folderUri: vscode.Uri,
		context: vscode.ExtensionContext,
		stateManager: CodeIndexStateManager,
	) {
		this.workspacePath = workspacePath
		this._folderUri = folderUri
		this.context = context
		this._stateManager = stateManager
	}

	// --- Public API ---

	/**
	 * Returns the workspaceState key for per-folder indexing enablement,
	 * keyed by the real workspace folder URI so local/remote schemes cannot collide.
	 */
	private _workspaceEnabledKey(): string {
		return "codeIndexWorkspaceEnabled:" + this._folderUri.toString(true)
	}

	public get isWorkspaceEnabled(): boolean {
		const explicit = this.context.workspaceState.get<boolean | undefined>(this._workspaceEnabledKey(), undefined)
		if (explicit !== undefined) return explicit
		return this.autoEnableDefault
	}

	public async setWorkspaceEnabled(enabled: boolean): Promise<void> {
		await this.context.workspaceState.update(this._workspaceEnabledKey(), enabled)
	}

	public get autoEnableDefault(): boolean {
		return this.context.globalState.get("codeIndexAutoEnableDefault", true)
	}

	public async setAutoEnableDefault(enabled: boolean): Promise<void> {
		await this.context.globalState.update("codeIndexAutoEnableDefault", enabled)
	}

	public get onProgressUpdate() {
		return this._stateManager.onProgressUpdate
	}

	private assertInitialized() {
		if (this._sembleProvider) {
			// When semble is active, we don't need orchestrator/searchService
			return
		}
		if (!this._configManager || !this._orchestrator || !this._searchService || !this._cacheManager) {
			throw new Error("CodeIndexManager not initialized. Call initialize() first.")
		}
	}

	public get state(): IndexingState {
		if (!this.isFeatureEnabled) {
			return "Standby"
		}
		if (this._sembleProvider) {
			return this._sembleProvider.state
		}
		this.assertInitialized()
		return this._orchestrator!.state
	}

	public get isFeatureEnabled(): boolean {
		return this._configManager?.isFeatureEnabled ?? false
	}

	public get isFeatureConfigured(): boolean {
		return this._configManager?.isFeatureConfigured ?? false
	}

	/** Whether configuration loading has succeeded, independently of service or indexing readiness. */
	public get isConfigurationLoaded(): boolean {
		return this._configManager?.isConfigurationLoaded ?? false
	}

	public get isInitialized(): boolean {
		try {
			this.assertInitialized()
			return true
		} catch {
			return false
		}
	}

	/**
	 * Initializes the manager with configuration and dependent services.
	 * Must be called before using any other methods.
	 * @returns Object indicating if a restart is needed
	 */
	public async initialize(contextProxy: ContextProxy): Promise<{ requiresRestart: boolean }> {
		if (this._disposed) return { requiresRestart: false }

		// 1. ConfigManager Initialization and Configuration Loading
		if (!this._configManager) {
			this._configManager = new CodeIndexConfigManager(contextProxy)
		}
		// Load configuration once to get current state and restart requirements
		const configManager = this._configManager
		const { requiresRestart } = await configManager.loadConfiguration()
		if (this._disposed || this._configManager !== configManager) return { requiresRestart }
		if (requiresRestart) this._requestedConfigRevision++

		// 2. Check if feature is enabled
		if (!this.isFeatureEnabled) {
			if (this._orchestrator) {
				this._orchestrator.stopIndexing()
			}
			if (this._sembleProvider) {
				this._sembleProvider.stopIndexing()
			}
			return { requiresRestart }
		}

		// 3. Check if workspace is available
		const workspacePath = this.workspacePath
		if (!workspacePath) {
			this._stateManager.setSystemState("Standby", "No workspace folder open")
			return { requiresRestart }
		}

		// 4. Check workspace-level enablement (before creating expensive services)
		if (!this.isWorkspaceEnabled) {
			this._stateManager.setSystemState("Standby", "Indexing not enabled for this workspace")
			return { requiresRestart }
		}

		if (
			(!this._serviceFactory && !this._sembleProvider) ||
			this._requestedConfigRevision !== this._installedConfigRevision
		) {
			await this.recreateAndStartServices(configManager)
		}

		return { requiresRestart }
	}

	private async recreateAndStartServices(configManager: CodeIndexConfigManager): Promise<void> {
		if (!this._cacheManager) {
			this._cacheManager = new CacheManager(this.context, this.workspacePath)
			this._cacheInitialization = this._cacheManager.initialize().catch((error: unknown) => {
				this._cacheManager = undefined
				this._cacheInitialization = undefined
				throw error
			})
		}
		await this._cacheInitialization
		if (
			this._disposed ||
			this._configManager !== configManager ||
			!this.isFeatureEnabled ||
			!this.isWorkspaceEnabled
		)
			return

		const requestedRevision = this._requestedConfigRevision
		const recreation = this._recreateServices()
		const generation = this._serviceGeneration
		if (
			!(await recreation) ||
			generation !== this._serviceGeneration ||
			requestedRevision !== this._requestedConfigRevision ||
			!this.isFeatureEnabled ||
			!this.isWorkspaceEnabled
		)
			return

		this._installedConfigRevision = requestedRevision
		if (this._sembleProvider) {
			await this._sembleProvider.startIndexing()
		} else {
			this.startIndexingInBackground()
		}
	}

	private startIndexingInBackground(): void {
		void this._orchestrator?.startIndexing().catch((error) => {
			console.error("[CodeIndexManager] Background indexing failed:", error)
		})
	}

	/**
	 * Initiates the indexing process (initial scan and starts watcher).
	 * Automatically recovers from error state if needed before starting.
	 *
	 * @important This method should NEVER be awaited as it starts a long-running background process.
	 * The indexing will continue asynchronously and progress will be reported through events.
	 */
	public async startIndexing(): Promise<void> {
		if (!this.isFeatureEnabled || !this.isWorkspaceEnabled) {
			return
		}

		if (this._configManager && this._requestedConfigRevision !== this._installedConfigRevision) {
			await this.recreateAndStartServices(this._configManager)
			return
		}

		// Delegate to semble provider if active
		if (this._sembleProvider) {
			await this._sembleProvider.startIndexing()
			return
		}

		// Check if we're in error state and recover if needed
		const currentStatus = this.getCurrentStatus()
		if (currentStatus.systemStatus === "Error") {
			await this.recoverFromError()

			// After recovery, we need to reinitialize since recoverFromError clears all services
			// This will be handled by the caller (webviewMessageHandler) checking isInitialized
			return
		}

		this.assertInitialized()
		await this._orchestrator!.startIndexing()
	}

	/**
	 * Stops any in-progress indexing operation and the file watcher.
	 */
	public stopIndexing(): void {
		if (this._sembleProvider) {
			this._sembleProvider.stopIndexing()
			return
		}
		if (this._orchestrator) {
			this._orchestrator.stopIndexing()
		}
	}

	/**
	 * Stops the file watcher and potentially cleans up resources.
	 */
	public stopWatcher(): void {
		if (!this.isFeatureEnabled) {
			return
		}
		if (this._orchestrator) {
			this._orchestrator.stopIndexing()
		}
	}

	/**
	 * Recovers from error state by clearing the error and resetting internal state.
	 * This allows the manager to be re-initialized after a recoverable error.
	 *
	 * This method clears all service instances (configManager, serviceFactory, orchestrator, searchService)
	 * to force a complete re-initialization on the next operation. This ensures a clean slate
	 * after recovering from errors such as network failures or configuration issues.
	 *
	 * @remarks
	 * - Safe to call even when not in error state (idempotent)
	 * - Does not restart indexing automatically - call initialize() after recovery
	 * - Service instances will be recreated on next initialize() call
	 * - Prevents race conditions from multiple concurrent recovery attempts
	 */
	public async recoverFromError(): Promise<void> {
		// Prevent race conditions from multiple rapid recovery attempts
		if (this._disposed || this._isRecoveringFromError) {
			return
		}

		this._isRecoveringFromError = true
		this._serviceGeneration++
		try {
			// Stop both the scan and watcher before discarding their owner.
			this._orchestrator?.stopIndexing()
			this._sembleProvider?.dispose()
			// Clear error state
			this._stateManager.setSystemState("Standby", "")
		} catch (error) {
			// Log error but continue with recovery - clearing service instances is more important
			console.error("Failed to clear error state during recovery:", error)
		} finally {
			// Force re-initialization by clearing service instances
			// This ensures a clean slate even if state update failed
			this._configManager = undefined
			this._serviceFactory = undefined
			this.disposeIgnoreController()
			this._orchestrator = undefined
			this._searchService = undefined
			this._sembleProvider = undefined

			// Reset the flag after recovery is complete
			this._isRecoveringFromError = false
		}
	}

	/**
	 * Cleans up the manager instance.
	 */
	public dispose(): void {
		if (this._disposed) return
		this._disposed = true
		this._serviceGeneration++
		this.stopIndexing()
		this.disposeIgnoreController()
		if (this._sembleProvider) {
			this._sembleProvider.dispose()
			this._sembleProvider = undefined
		}
		this._stateManager.dispose()
	}

	private disposeIgnoreController(): void {
		this._rooIgnoreController?.dispose()
		this._rooIgnoreController = undefined
	}

	/**
	 * Clears all index data by stopping the watcher, clearing the Qdrant collection,
	 * and deleting the cache file.
	 */
	public async clearIndexData(): Promise<void> {
		if (!this.isFeatureEnabled) {
			return
		}
		if (this._sembleProvider) {
			await this._sembleProvider.clearIndexData()
			return
		}
		this.assertInitialized()
		await this._orchestrator!.clearIndexData()
		await this._cacheManager!.clearCacheFile()
	}

	// --- Private Helpers ---

	public getCurrentStatus() {
		const status = this._stateManager.getCurrentStatus()
		return {
			...status,
			workspacePath: this.workspacePath,
			workspaceEnabled: this.isWorkspaceEnabled,
			autoEnableDefault: this.autoEnableDefault,
		}
	}

	public async searchIndex(query: string, directoryPrefix?: string): Promise<VectorStoreSearchResult[]> {
		if (
			!this.isFeatureEnabled ||
			!this.isWorkspaceEnabled ||
			this._requestedConfigRevision !== this._installedConfigRevision
		) {
			return []
		}
		if (this._sembleProvider) {
			return this._sembleProvider.searchIndex(query, directoryPrefix)
		}
		this.assertInitialized()
		return this._searchService!.searchIndex(query, directoryPrefix)
	}

	/**
	 * Private helper method to recreate services with current configuration.
	 * Used by both initialize() and handleSettingsChange().
	 */
	private async _recreateServices(): Promise<boolean> {
		if (this._disposed) return false
		const generation = ++this._serviceGeneration
		const isCurrent = () => generation === this._serviceGeneration
		this._orchestrator?.stopIndexing()
		this.disposeIgnoreController()
		// Dispose existing semble provider if switching away
		if (this._sembleProvider) {
			this._sembleProvider.dispose()
			this._sembleProvider = undefined
		}
		// Clear existing services to ensure clean state
		this._orchestrator = undefined
		this._searchService = undefined
		this._serviceFactory = undefined

		// Branch: if provider is "semble", create SembleProvider instead of external services
		if (this._configManager!.currentEmbedderProvider === "semble") {
			this._sembleProvider = new SembleProvider(this.workspacePath, this.context, this._stateManager)
			await this._sembleProvider.initialize()
			return isCurrent()
		}

		// (Re)Initialize service factory for external providers
		const serviceFactory = new CodeIndexServiceFactory(
			this._configManager!,
			this.workspacePath,
			this._cacheManager!,
		)

		const ignoreInstance = ignore()
		const workspacePath = this.workspacePath

		if (!workspacePath) {
			this._stateManager.setSystemState("Standby", "")
			return false
		}

		// Create .gitignore instance
		const ignorePath = path.join(workspacePath, ".gitignore")
		try {
			const content = await fs.readFile(ignorePath, "utf8")
			ignoreInstance.add(content)
			ignoreInstance.add(".gitignore")
		} catch (error) {
			if (!isCurrent()) return false
			// Should never happen: reading file failed even though it exists
			console.error("Unexpected error loading .gitignore:", error)
			TelemetryService.instance.captureEvent(TelemetryEventName.CODE_INDEX_ERROR, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
				location: "_recreateServices",
			})
		}

		if (!isCurrent()) return false

		// Create RooIgnoreController instance
		const rooIgnoreController = new RooIgnoreController(workspacePath)
		this._rooIgnoreController = rooIgnoreController
		try {
			await rooIgnoreController.initialize()
			if (!isCurrent() || this._rooIgnoreController !== rooIgnoreController) return false

			// (Re)Create shared service instances
			const { embedder, vectorStore, scanner, fileWatcher } = serviceFactory.createServices(
				this.context,
				this._cacheManager!,
				ignoreInstance,
				rooIgnoreController,
			)

			// (Re)Initialize orchestrator
			this._orchestrator = new CodeIndexOrchestrator(
				this._configManager!,
				this._stateManager,
				this.workspacePath,
				this._cacheManager!,
				vectorStore,
				scanner,
				fileWatcher,
			)

			// (Re)Initialize search service
			this._searchService = new CodeIndexSearchService(
				this._configManager!,
				this._stateManager,
				embedder,
				vectorStore,
			)

			this._serviceFactory = serviceFactory
			// Clear any error state after successful recreation
			this._stateManager.setSystemState("Standby", "")
			return isCurrent()
		} catch (error) {
			if (!isCurrent()) return false
			if (this._rooIgnoreController === rooIgnoreController) this.disposeIgnoreController()
			throw error
		}
	}

	/**
	 * Handle code index settings changes.
	 * This method should be called when code index settings are updated
	 * to ensure the CodeIndexConfigManager picks up the new configuration.
	 * If the configuration changes require a restart, the service will be restarted.
	 */
	public async handleSettingsChange(): Promise<void> {
		const configManager = this._configManager
		if (!this._disposed && configManager) {
			const { requiresRestart } = await configManager.loadConfiguration()
			if (this._disposed || this._configManager !== configManager) return
			if (requiresRestart) this._requestedConfigRevision++

			const isFeatureEnabled = this.isFeatureEnabled
			const isFeatureConfigured = this.isFeatureConfigured

			// If feature is disabled, stop the service (including any active scan)
			if (!isFeatureEnabled) {
				this.stopIndexing()
				this._stateManager.setSystemState("Standby", "Code indexing is disabled")
				return
			}

			if (
				this._requestedConfigRevision !== this._installedConfigRevision &&
				isFeatureConfigured &&
				this.isWorkspaceEnabled
			) {
				try {
					await this.recreateAndStartServices(configManager)
				} catch (error) {
					// Error state already set in _recreateServices
					console.error("Failed to recreate services:", error)
					TelemetryService.instance.captureEvent(TelemetryEventName.CODE_INDEX_ERROR, {
						error: error instanceof Error ? error.message : String(error),
						stack: error instanceof Error ? error.stack : undefined,
						location: "handleSettingsChange",
					})
					// Re-throw the error so the caller knows validation failed
					throw error
				}
			}
		}
	}
}
