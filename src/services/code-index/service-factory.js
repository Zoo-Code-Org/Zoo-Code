import { t } from "../../i18n";
import { EmbedderFactory } from "./embedders/embedder-factory";
import { EmbedderValidationManager } from "./embedders/embedder-validation-manager";
import { VectorStoreFactory } from "./vector-store/vector-store-factory";
import { codeParser } from "./processors";
import { DirectoryScannerFactory } from "./processors/directory-scanner-factory";
import { FileWatcherFactory } from "./processors/file-watcher-factory";
/**
 * Factory class responsible for creating and configuring code indexing service dependencies.
 */
export class CodeIndexServiceFactory {
    configManager;
    workspacePath;
    cacheManager;
    // TODO: Remove all factory and validation manager dependencies below once the workspace scope
    // supplies them to CodeIndexManager via DI and it calls them directly.
    // https://github.com/Zoo-Code-Org/Zoo-Code/issues/1817
    embedderFactory = new EmbedderFactory();
    vectorStoreFactory = new VectorStoreFactory();
    directoryScannerFactory = new DirectoryScannerFactory();
    fileWatcherFactory = new FileWatcherFactory();
    embedderValidationManager = new EmbedderValidationManager();
    constructor(configManager, workspacePath, cacheManager) {
        this.configManager = configManager;
        this.workspacePath = workspacePath;
        this.cacheManager = cacheManager;
    }
    /**
     * Validates an embedder instance to ensure it's properly configured.
     * @param embedder The embedder instance to validate
     * @returns Promise resolving to validation result
     */
    // TODO: Remove this proxy and have CodeIndexManager call the injected validation manager directly.
    // https://github.com/Zoo-Code-Org/Zoo-Code/issues/1817
    validateEmbedder(embedder) {
        return this.embedderValidationManager.validateEmbedder(embedder);
    }
    /**
     * Creates all required service dependencies if the service is properly configured.
     * @throws Error if the service is not properly configured
     */
    createServices(context, cacheManager, ignoreInstance, rooIgnoreController) {
        if (!this.configManager.isFeatureConfigured) {
            throw new Error(t("embeddings:serviceFactory.codeIndexingNotConfigured"));
        }
        const config = this.configManager.getConfig();
        const embedder = this.embedderFactory.create(config);
        const vectorStore = this.vectorStoreFactory.create(config, this.workspacePath);
        const parser = codeParser;
        const scanner = this.directoryScannerFactory.create({
            embedder,
            vectorStore,
            parser,
            cacheManager: this.cacheManager,
            ignoreInstance,
        });
        const fileWatcher = this.fileWatcherFactory.create({
            workspacePath: this.workspacePath,
            context,
            embedder,
            vectorStore,
            cacheManager,
            ignoreInstance,
            rooIgnoreController,
        });
        return {
            embedder,
            vectorStore,
            parser,
            scanner,
            fileWatcher,
        };
    }
}
//# sourceMappingURL=service-factory.js.map