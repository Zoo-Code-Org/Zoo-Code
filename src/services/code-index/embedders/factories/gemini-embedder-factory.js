import { GeminiEmbedder } from "../gemini";
import { requireSetting } from "./require-setting";
export class GeminiEmbedderFactory {
    create({ geminiOptions, modelId }) {
        return new GeminiEmbedder(requireSetting(geminiOptions?.apiKey, "embeddings:serviceFactory.geminiConfigMissing"), modelId);
    }
}
//# sourceMappingURL=gemini-embedder-factory.js.map