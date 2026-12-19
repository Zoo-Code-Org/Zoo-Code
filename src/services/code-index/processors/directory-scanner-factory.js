import { DirectoryScanner } from "./scanner";
import { getEmbeddingBatchSize } from "./get-embedding-batch-size";
export class DirectoryScannerFactory {
    create({ embedder, vectorStore, parser, cacheManager, ignoreInstance, }) {
        return new DirectoryScanner(embedder, vectorStore, parser, cacheManager, ignoreInstance, getEmbeddingBatchSize());
    }
}
//# sourceMappingURL=directory-scanner-factory.js.map