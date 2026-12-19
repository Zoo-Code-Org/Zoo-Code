import { isRetiredProvider, providerIdentifiers, retiredProviderIdentifiers, } from "@roo-code/types";
import { getRouterRemovalMessage } from "../core/config/routerRemoval";
import { AnthropicHandler, AwsBedrockHandler, OpenRouterHandler, PoeHandler, VertexHandler, AnthropicVertexHandler, OpenAiHandler, OpenAiCodexHandler, LmStudioHandler, GeminiHandler, OpenAiNativeHandler, DeepSeekHandler, MoonshotHandler, KimiCodeHandler, MistralHandler, VsCodeLmHandler, GitHubCopilotHandler, RequestyHandler, UnboundHandler, FakeAIHandler, XAIHandler, LiteLLMHandler, QwenCodeHandler, SambaNovaHandler, ZAiHandler, FireworksHandler, FriendliHandler, VercelAiGatewayHandler, OpencodeGoHandler, CommandCodeHandler, KenariHandler, NanoGptHandler, ZooGatewayHandler, MiniMaxHandler, MimoHandler, BasetenHandler, } from "./providers";
import { NativeOllamaHandler } from "./providers/native-ollama";
export { disposeApiHandler } from "./dispose-api-handler";
export function buildApiHandler(configuration) {
    const { apiProvider, ...options } = configuration;
    if (apiProvider === retiredProviderIdentifiers.roo) {
        throw new Error(getRouterRemovalMessage());
    }
    if (apiProvider === retiredProviderIdentifiers.geminiCli) {
        throw new Error("Gemini CLI is no longer supported. Select a supported provider in your API profile settings.");
    }
    if (apiProvider && isRetiredProvider(apiProvider)) {
        throw new Error(`Sorry, this provider is no longer supported. We saw very few Roo users actually using it and we need to reduce the surface area of our codebase so we can keep shipping fast and serving our community well in this space. It was a really hard decision but it lets us focus on what matters most to you. It sucks, we know.\n\nPlease select a different provider in your API profile settings.`);
    }
    switch (apiProvider) {
        case providerIdentifiers.anthropic:
            return new AnthropicHandler(options);
        case providerIdentifiers.openrouter:
            return new OpenRouterHandler(options);
        case providerIdentifiers.bedrock:
            return new AwsBedrockHandler(options);
        case providerIdentifiers.vertex:
            return options.apiModelId?.startsWith("claude")
                ? new AnthropicVertexHandler(options)
                : new VertexHandler(options);
        case providerIdentifiers.openai:
            return new OpenAiHandler(options);
        case providerIdentifiers.ollama:
            return new NativeOllamaHandler(options);
        case providerIdentifiers.lmstudio:
            return new LmStudioHandler(options);
        case providerIdentifiers.gemini:
            return new GeminiHandler(options);
        case providerIdentifiers.openaiCodex:
            return new OpenAiCodexHandler(options);
        case providerIdentifiers.openaiNative:
            return new OpenAiNativeHandler(options);
        case providerIdentifiers.deepseek:
            return new DeepSeekHandler(options);
        case providerIdentifiers.qwenCode:
            return new QwenCodeHandler(options);
        case providerIdentifiers.moonshot:
            return new MoonshotHandler(options);
        case providerIdentifiers.kimiCode:
            return new KimiCodeHandler(options);
        case providerIdentifiers.vscodeLm:
            return new VsCodeLmHandler(options);
        case providerIdentifiers.githubCopilot:
            return new GitHubCopilotHandler(options);
        case providerIdentifiers.mistral:
            return new MistralHandler(options);
        case providerIdentifiers.requesty:
            return new RequestyHandler(options);
        case providerIdentifiers.unbound:
            return new UnboundHandler(options);
        case providerIdentifiers.fakeAi:
            return new FakeAIHandler(options);
        case providerIdentifiers.xai:
            return new XAIHandler(options);
        case providerIdentifiers.litellm:
            return new LiteLLMHandler(options);
        case providerIdentifiers.sambanova:
            return new SambaNovaHandler(options);
        case providerIdentifiers.mimo:
            return new MimoHandler(options);
        case providerIdentifiers.zai:
            return new ZAiHandler(options);
        case providerIdentifiers.fireworks:
            return new FireworksHandler(options);
        case providerIdentifiers.friendli:
            return new FriendliHandler(options);
        case providerIdentifiers.vercelAiGateway:
            return new VercelAiGatewayHandler(options);
        case providerIdentifiers.opencodeGo:
            return new OpencodeGoHandler(options);
        case providerIdentifiers.commandCode:
            return new CommandCodeHandler(options);
        case providerIdentifiers.kenari:
            return new KenariHandler(options);
        case providerIdentifiers.nanogpt:
            return new NanoGptHandler(options);
        case providerIdentifiers.zooGateway:
            return new ZooGatewayHandler(options);
        case providerIdentifiers.minimax:
            return new MiniMaxHandler(options);
        case providerIdentifiers.baseten:
            return new BasetenHandler(options);
        case providerIdentifiers.poe:
            return new PoeHandler(options);
        default:
            return new AnthropicHandler(options);
    }
}
//# sourceMappingURL=index.js.map