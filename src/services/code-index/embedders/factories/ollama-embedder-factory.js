import { CodeIndexOllamaEmbedder } from "../ollama";
import { requireSetting } from "./require-setting";
export class OllamaEmbedderFactory {
    create({ ollamaOptions, modelId }) {
        return new CodeIndexOllamaEmbedder({
            ...ollamaOptions,
            ollamaBaseUrl: requireSetting(ollamaOptions?.ollamaBaseUrl, "embeddings:serviceFactory.ollamaConfigMissing"),
            ollamaModelId: modelId,
        });
    }
}
//# sourceMappingURL=ollama-embedder-factory.js.map