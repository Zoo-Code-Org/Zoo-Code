// npx vitest run src/api/__tests__/index.spec.ts
// Mock vscode first to avoid import errors
vitest.mock("vscode", () => ({
    workspace: {
        getConfiguration: () => ({
            get: (_key, defaultValue) => defaultValue,
        }),
    },
}));
// Replace handlers with inert classes (no-op constructors) that keep the real prototype
// chain, so tests exercise routing and can still inspect methods such as fetchModels.
const { inertClass } = vitest.hoisted(() => ({
    inertClass: (actual) => {
        if (typeof actual !== "function" || !actual.prototype) {
            return actual;
        }
        const Inert = class {
        };
        Object.setPrototypeOf(Inert.prototype, actual.prototype);
        return Inert;
    },
}));
vitest.mock("../providers", async () => {
    const providers = await vitest.importActual("../providers");
    return Object.fromEntries(Object.entries(providers).map(([name, actual]) => [name, inertClass(actual)]));
});
vitest.mock("../providers/native-ollama", async () => {
    const actual = await vitest.importActual("../providers/native-ollama");
    return { NativeOllamaHandler: inertClass(actual.NativeOllamaHandler) };
});
import { dynamicProviders, localProviders, providerIdentifiers, retiredProviderIdentifiers, } from "@roo-code/types";
import { buildApiHandler, disposeApiHandler } from "../index";
import { AnthropicHandler, AnthropicVertexHandler, AwsBedrockHandler, BasetenHandler, DeepSeekHandler, FakeAIHandler, FireworksHandler, FriendliHandler, GeminiHandler, KenariHandler, KimiCodeHandler, LiteLLMHandler, LmStudioHandler, MiniMaxHandler, MimoHandler, MistralHandler, MoonshotHandler, NanoGptHandler, OpenAiCodexHandler, OpenAiHandler, OpenAiNativeHandler, OpencodeGoHandler, CommandCodeHandler, OpenRouterHandler, PoeHandler, QwenCodeHandler, RequestyHandler, SambaNovaHandler, UnboundHandler, VercelAiGatewayHandler, VertexHandler, VsCodeLmHandler, GitHubCopilotHandler, XAIHandler, ZAiHandler, ZooGatewayHandler, } from "../providers";
import { NativeOllamaHandler } from "../providers/native-ollama";
const expectedHandlers = {
    [providerIdentifiers.anthropic]: AnthropicHandler,
    [providerIdentifiers.openrouter]: OpenRouterHandler,
    [providerIdentifiers.bedrock]: AwsBedrockHandler,
    [providerIdentifiers.openai]: OpenAiHandler,
    [providerIdentifiers.ollama]: NativeOllamaHandler,
    [providerIdentifiers.lmstudio]: LmStudioHandler,
    [providerIdentifiers.gemini]: GeminiHandler,
    [providerIdentifiers.openaiCodex]: OpenAiCodexHandler,
    [providerIdentifiers.openaiNative]: OpenAiNativeHandler,
    [providerIdentifiers.deepseek]: DeepSeekHandler,
    [providerIdentifiers.qwenCode]: QwenCodeHandler,
    [providerIdentifiers.moonshot]: MoonshotHandler,
    [providerIdentifiers.kimiCode]: KimiCodeHandler,
    [providerIdentifiers.vscodeLm]: VsCodeLmHandler,
    [providerIdentifiers.githubCopilot]: GitHubCopilotHandler,
    [providerIdentifiers.mistral]: MistralHandler,
    [providerIdentifiers.requesty]: RequestyHandler,
    [providerIdentifiers.unbound]: UnboundHandler,
    [providerIdentifiers.fakeAi]: FakeAIHandler,
    [providerIdentifiers.xai]: XAIHandler,
    [providerIdentifiers.litellm]: LiteLLMHandler,
    [providerIdentifiers.sambanova]: SambaNovaHandler,
    [providerIdentifiers.mimo]: MimoHandler,
    [providerIdentifiers.zai]: ZAiHandler,
    [providerIdentifiers.fireworks]: FireworksHandler,
    [providerIdentifiers.friendli]: FriendliHandler,
    [providerIdentifiers.vercelAiGateway]: VercelAiGatewayHandler,
    [providerIdentifiers.opencodeGo]: OpencodeGoHandler,
    [providerIdentifiers.commandCode]: CommandCodeHandler,
    [providerIdentifiers.kenari]: KenariHandler,
    [providerIdentifiers.nanogpt]: NanoGptHandler,
    [providerIdentifiers.zooGateway]: ZooGatewayHandler,
    [providerIdentifiers.minimax]: MiniMaxHandler,
    [providerIdentifiers.baseten]: BasetenHandler,
    [providerIdentifiers.poe]: PoeHandler,
};
const expectedHandlerEntries = Object.entries(expectedHandlers);
describe("disposeApiHandler", () => {
    const baseHandler = () => buildApiHandler({ apiProvider: providerIdentifiers.fakeAi });
    it("calls dispose on a handler that owns resources", () => {
        const dispose = vi.fn();
        const handler = Object.assign(Object.create(baseHandler()), { dispose });
        disposeApiHandler(handler);
        expect(dispose).toHaveBeenCalledOnce();
    });
    it("ignores handlers without dispose, a non-function dispose, and a missing handler", () => {
        expect(() => disposeApiHandler(undefined)).not.toThrow();
        expect(() => disposeApiHandler(Object.create(baseHandler()))).not.toThrow();
        expect(() => disposeApiHandler(Object.assign(Object.create(baseHandler()), { dispose: true }))).not.toThrow();
    });
});
describe("buildApiHandler", () => {
    it.each(expectedHandlerEntries)("returns the expected handler for %s", (apiProvider, Handler) => {
        const handler = buildApiHandler({ apiProvider });
        expect(handler).toBeInstanceOf(Handler);
    });
    it("keeps the generic VS Code LM provider free of Copilot-specific behavior", () => {
        expect(buildApiHandler({ apiProvider: providerIdentifiers.vscodeLm })).not.toBeInstanceOf(GitHubCopilotHandler);
    });
    it.each([
        ["an unspecified model", undefined, VertexHandler],
        ["non-Claude models", "non-claude-test-model", VertexHandler],
        ["Claude models", "claude-test-model", AnthropicVertexHandler],
    ])("returns the expected Vertex handler for %s", (_description, apiModelId, Handler) => {
        const handler = buildApiHandler({
            apiProvider: providerIdentifiers.vertex,
            apiModelId,
        });
        expect(handler).toBeInstanceOf(Handler);
    });
    it("preserves the dedicated removal error for the retired Roo provider", () => {
        expect(() => buildApiHandler({
            apiProvider: retiredProviderIdentifiers.roo,
        })).toThrow("Roo Code Router has been removed");
    });
    it("rejects Gemini CLI instead of constructing an Anthropic handler", () => {
        expect(() => buildApiHandler({ apiProvider: retiredProviderIdentifiers.geminiCli })).toThrow("Gemini CLI is no longer supported. Select a supported provider in your API profile settings.");
    });
    it("rejects other retired providers", () => {
        expect(() => buildApiHandler({
            apiProvider: retiredProviderIdentifiers.cerebras,
        })).toThrow("this provider is no longer supported");
    });
    it("falls back to Anthropic for an unsupported provider value", () => {
        const handler = buildApiHandler({
            apiProvider: "unsupported-provider",
        });
        expect(handler).toBeInstanceOf(AnthropicHandler);
    });
});
// fetchModels is optional on ApiHandler, so this replaces the old fetcher switch's
// exhaustiveness check: every RouterName must build a handler that implements it.
describe("buildApiHandler model catalog coverage", () => {
    const routerNames = [...dynamicProviders, ...localProviders];
    it("covers at least one router", () => {
        expect(routerNames.length).toBeGreaterThan(0);
    });
    it.each(routerNames)("returns a handler implementing fetchModels for %s", (apiProvider) => {
        const handler = buildApiHandler({ apiProvider });
        expect(handler).not.toBeInstanceOf(AnthropicHandler);
        expect(typeof handler.fetchModels).toBe("function");
        expect(typeof handler.getModelCacheScope).toBe("function");
    });
    it("does not expose fetchModels on the default fallback handler", () => {
        const handler = buildApiHandler({
            apiProvider: "unsupported-provider",
        });
        expect(handler.fetchModels).toBeUndefined();
    });
});
//# sourceMappingURL=index.spec.js.map