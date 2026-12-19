import { OpenRouterEmbedder } from "../openrouter";
import { requireSetting } from "./require-setting";
export class OpenRouterEmbedderFactory {
    create({ openRouterOptions, modelId }) {
        return new OpenRouterEmbedder(requireSetting(openRouterOptions?.apiKey, "embeddings:serviceFactory.openRouterConfigMissing"), modelId, undefined, // maxItemTokens
        openRouterOptions?.specificProvider);
    }
}
//# sourceMappingURL=openrouter-embedder-factory.js.map