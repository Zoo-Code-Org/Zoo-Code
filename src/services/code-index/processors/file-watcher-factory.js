import { FileWatcher } from "./file-watcher";
import { getEmbeddingBatchSize } from "./get-embedding-batch-size";
export class FileWatcherFactory {
    create({ workspacePath, context, cacheManager, embedder, vectorStore, ignoreInstance, rooIgnoreController, }) {
        return new FileWatcher(workspacePath, context, cacheManager, embedder, vectorStore, ignoreInstance, rooIgnoreController, getEmbeddingBatchSize());
    }
}
//# sourceMappingURL=file-watcher-factory.js.map