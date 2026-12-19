import { VercelAiGatewayEmbedder } from "../vercel-ai-gateway";
import { requireSetting } from "./require-setting";
export class VercelAiGatewayEmbedderFactory {
    create({ vercelAiGatewayOptions, modelId }) {
        return new VercelAiGatewayEmbedder(requireSetting(vercelAiGatewayOptions?.apiKey, "embeddings:serviceFactory.vercelAiGatewayConfigMissing"), modelId);
    }
}
//# sourceMappingURL=vercel-ai-gateway-embedder-factory.js.map