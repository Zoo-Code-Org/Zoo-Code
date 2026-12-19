/** Coordinates workspace enablement without owning the underlying indexing services. */
export class WorkspaceIndexingEnablementManager {
    manager;
    constructor(manager) {
        this.manager = manager;
    }
    async setEnabled(enabled, provider) {
        await this.manager.setWorkspaceEnabled(enabled);
        if (enabled && this.manager.isFeatureEnabled && this.manager.isFeatureConfigured) {
            await this.manager.initialize(provider.contextProxy);
            void this.manager.startIndexing().catch((error) => provider.log(`Indexing error: ${error}`));
        }
        else if (!enabled) {
            this.manager.stopIndexing();
        }
        await provider.postMessageToWebview({
            type: "indexingStatusUpdate",
            values: this.manager.getCurrentStatus(),
        });
    }
}
//# sourceMappingURL=workspace-indexing-enablement-manager.js.map