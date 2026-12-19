import { OpenAICompatibleEmbedder } from "../openai-compatible";
import { requireSetting } from "./require-setting";
export class OpenAICompatibleEmbedderFactory {
    create({ openAiCompatibleOptions, modelId }) {
        return new OpenAICompatibleEmbedder(requireSetting(openAiCompatibleOptions?.baseUrl, "embeddings:validation.baseUrlRequired"), requireSetting(openAiCompatibleOptions?.apiKey, "embeddings:validation.apiKeyRequired"), modelId);
    }
}
//# sourceMappingURL=openai-compatible-embedder-factory.js.map