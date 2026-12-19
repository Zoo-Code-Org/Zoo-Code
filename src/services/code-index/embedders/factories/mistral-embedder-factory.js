import { MistralEmbedder } from "../mistral";
import { requireSetting } from "./require-setting";
export class MistralEmbedderFactory {
    create({ mistralOptions, modelId }) {
        return new MistralEmbedder(requireSetting(mistralOptions?.apiKey, "embeddings:serviceFactory.mistralConfigMissing"), modelId);
    }
}
//# sourceMappingURL=mistral-embedder-factory.js.map