import { OpenAiEmbedder } from "../openai";
import { requireSetting } from "./require-setting";
export class OpenAiEmbedderFactory {
    create({ openAiOptions, modelId }) {
        return new OpenAiEmbedder({
            ...openAiOptions,
            openAiNativeApiKey: requireSetting(openAiOptions?.openAiNativeApiKey, "embeddings:serviceFactory.openAiConfigMissing"),
            openAiEmbeddingModelId: modelId,
        });
    }
}
//# sourceMappingURL=openai-embedder-factory.js.map