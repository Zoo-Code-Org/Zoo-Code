import { BedrockEmbedder } from "../bedrock";
import { requireSetting } from "./require-setting";
export class BedrockEmbedderFactory {
    create({ bedrockOptions, modelId }) {
        return new BedrockEmbedder(requireSetting(bedrockOptions?.region, "embeddings:serviceFactory.bedrockConfigMissing"), bedrockOptions?.profile, modelId);
    }
}
//# sourceMappingURL=bedrock-embedder-factory.js.map