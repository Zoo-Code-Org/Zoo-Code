// npx vitest run src/shared/__tests__/ProfileValidator.spec.ts
import { providerIdentifiers, retiredProviderIdentifiers, } from "@roo-code/types";
import { ProfileValidator } from "../ProfileValidator";
describe("ProfileValidator", () => {
    describe("isProfileAllowed", () => {
        it.each([
            ["openai", { openAiModelId: "model" }],
            ["anthropic", { apiModelId: "model" }],
            ["openaiNative", { apiModelId: "model" }],
            ["bedrock", { apiModelId: "model" }],
            ["vertex", { apiModelId: "model" }],
            ["gemini", { apiModelId: "model" }],
            ["mistral", { apiModelId: "model" }],
            ["deepseek", { apiModelId: "model" }],
            ["xai", { apiModelId: "model" }],
            ["sambanova", { apiModelId: "model" }],
            ["fireworks", { apiModelId: "model" }],
            ["friendli", { apiModelId: "model" }],
            ["litellm", { litellmModelId: "model" }],
            ["lmstudio", { lmStudioModelId: "model" }],
            ["vscodeLm", { vsCodeLmModelSelector: { id: "model" } }],
            ["openrouter", { openRouterModelId: "model" }],
            ["ollama", { ollamaModelId: "model" }],
            ["requesty", { requestyModelId: "model" }],
            ["unbound", { unboundModelId: "model" }],
            ["poe", { apiModelId: "model" }],
            ["moonshot", { apiModelId: "model" }],
            ["kimiCode", { apiModelId: "model" }],
            ["minimax", { apiModelId: "model" }],
            ["mimo", { apiModelId: "model" }],
            ["openaiCodex", { apiModelId: "model" }],
            ["qwenCode", { apiModelId: "model" }],
            ["zai", { apiModelId: "model" }],
            ["baseten", { apiModelId: "model" }],
            ["vercelAiGateway", { vercelAiGatewayModelId: "model" }],
            ["zooGateway", { zooGatewayModelId: "model" }],
            ["nanogpt", { nanoGptModelId: "model" }],
            ["kenari", { kenariModelId: "model" }],
            ["opencodeGo", { opencodeGoModelId: "model" }],
            ["commandCode", { commandCodeModelId: "model" }],
        ])("resolves %s model fields through canonical identifiers", (identifierKey, profileSettings) => {
            const canonicalIdentifier = providerIdentifiers[identifierKey];
            const modelId = "model";
            const profile = {
                apiProvider: canonicalIdentifier,
                ...profileSettings,
            };
            const allowList = {
                allowAll: false,
                providers: {
                    [canonicalIdentifier]: { allowAll: false, models: [modelId] },
                },
            };
            expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(true);
            const negativeAllowList = {
                allowAll: false,
                providers: {
                    [canonicalIdentifier]: { allowAll: false, models: ["other-model"] },
                },
            };
            expect(ProfileValidator.isProfileAllowed(profile, negativeAllowList)).toBe(false);
        });
        it.each([
            { providerAllowAll: false, expected: false },
            { providerAllowAll: true, expected: true },
        ])("preserves missing-model fallback behavior when provider allowAll is $providerAllowAll", ({ providerAllowAll, expected }) => {
            const profile = {
                apiProvider: providerIdentifiers.openai,
            };
            const allowList = {
                allowAll: false,
                providers: {
                    [providerIdentifiers.openai]: { allowAll: providerAllowAll },
                },
            };
            expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(expected);
        });
        it("should allow any profile when allowAll is true", () => {
            const allowList = {
                allowAll: true,
                providers: {},
            };
            const profile = {
                apiProvider: providerIdentifiers.openai,
                openAiModelId: "gpt-4",
            };
            expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(true);
        });
        it("should reject profiles without an apiProvider", () => {
            const allowList = {
                allowAll: false,
                providers: {
                    openai: { allowAll: true },
                },
            };
            const profile = {};
            expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(false);
        });
        it("should reject profiles with provider not in allow list", () => {
            const allowList = {
                allowAll: false,
                providers: {
                    anthropic: { allowAll: true },
                    gemini: { allowAll: false, models: ["gemini-pro"] },
                },
            };
            const profile = {
                apiProvider: providerIdentifiers.openai,
                openAiModelId: "gpt-4",
            };
            expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(false);
        });
        it("should allow providers with allowAll=true regardless of model", () => {
            const allowList = {
                allowAll: false,
                providers: {
                    openai: { allowAll: true },
                },
            };
            const profile = {
                apiProvider: providerIdentifiers.openai,
                openAiModelId: "any-model-id",
            };
            expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(true);
        });
        it("should reject if provider exists but model ID is missing", () => {
            const allowList = {
                allowAll: false,
                providers: {
                    openai: { allowAll: false, models: ["gpt-4"] },
                },
            };
            const profile = {
                apiProvider: providerIdentifiers.openai,
            };
            expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(false);
        });
        it("should allow if model is in the allowed models list", () => {
            const allowList = {
                allowAll: false,
                providers: {
                    openai: { allowAll: false, models: ["gpt-3.5-turbo", "gpt-4"] },
                },
            };
            const profile = {
                apiProvider: providerIdentifiers.openai,
                openAiModelId: "gpt-4",
            };
            expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(true);
        });
        it("should reject if model is not in the allowed models list", () => {
            const allowList = {
                allowAll: false,
                providers: {
                    openai: { allowAll: false, models: ["gpt-3.5-turbo"] },
                },
            };
            const profile = {
                apiProvider: providerIdentifiers.openai,
                openAiModelId: "gpt-4",
            };
            expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(false);
        });
        it("should handle undefined models array in provider config", () => {
            const allowList = {
                allowAll: false,
                providers: {
                    openai: { allowAll: false },
                },
            };
            const profile = {
                apiProvider: providerIdentifiers.openai,
                openAiModelId: "gpt-4",
            };
            expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(false);
        });
        it("should extract openAiModelId for openai provider", () => {
            const allowList = {
                allowAll: false,
                providers: {
                    openai: { allowAll: false, models: ["gpt-4"] },
                },
            };
            const profile = {
                apiProvider: providerIdentifiers.openai,
                openAiModelId: "gpt-4",
            };
            expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(true);
        });
        it("should extract apiModelId for anthropic provider", () => {
            const allowList = {
                allowAll: false,
                providers: {
                    anthropic: { allowAll: false, models: ["claude-3-opus"] },
                },
            };
            const profile = {
                apiProvider: providerIdentifiers.anthropic,
                apiModelId: "claude-3-opus",
            };
            expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(true);
        });
        it("should extract ollamaModelId for ollama provider", () => {
            const allowList = {
                allowAll: false,
                providers: {
                    ollama: { allowAll: false, models: ["llama3"] },
                },
            };
            const profile = {
                apiProvider: providerIdentifiers.ollama,
                ollamaModelId: "llama3",
            };
            expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(true);
        });
        // Test specific providers that use apiModelId
        const apiModelProviders = [
            providerIdentifiers.anthropic,
            providerIdentifiers.openaiNative,
            providerIdentifiers.bedrock,
            providerIdentifiers.vertex,
            providerIdentifiers.gemini,
            providerIdentifiers.mistral,
            providerIdentifiers.deepseek,
            providerIdentifiers.xai,
            providerIdentifiers.sambanova,
            providerIdentifiers.fireworks,
            providerIdentifiers.friendli,
        ];
        apiModelProviders.forEach((provider) => {
            it(`should extract apiModelId for ${provider} provider`, () => {
                const allowList = {
                    allowAll: false,
                    providers: {
                        [provider]: { allowAll: false, models: ["test-model"] },
                    },
                };
                const profile = {
                    apiProvider: provider,
                    apiModelId: "test-model",
                };
                expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(true);
            });
        });
        // Test for litellm provider which uses litellmModelId
        it(`should extract litellmModelId for litellm provider`, () => {
            const allowList = {
                allowAll: false,
                providers: {
                    [providerIdentifiers.litellm]: { allowAll: false, models: ["test-model"] },
                },
            };
            const profile = {
                apiProvider: providerIdentifiers.litellm,
                litellmModelId: "test-model",
            };
            expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(true);
        });
        it("should extract vsCodeLmModelSelector.id for vscode-lm provider", () => {
            const allowList = {
                allowAll: false,
                providers: {
                    [providerIdentifiers.vscodeLm]: { allowAll: false, models: ["copilot-gpt-3.5"] },
                },
            };
            const profile = {
                apiProvider: providerIdentifiers.vscodeLm,
                vsCodeLmModelSelector: { id: "copilot-gpt-3.5" },
            };
            expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(true);
        });
        it.each([
            ["allows an allow-listed model", "copilot-gpt-3.5", true],
            ["blocks a model outside the allow-list", "copilot-other", false],
        ])("enforces the organization allow-list for the GitHub Copilot provider: %s", (_label, id, allowed) => {
            const allowList = {
                allowAll: false,
                providers: { [providerIdentifiers.githubCopilot]: { allowAll: false, models: ["copilot-gpt-3.5"] } },
            };
            const profile = {
                apiProvider: providerIdentifiers.githubCopilot,
                vsCodeLmModelSelector: { vendor: "copilot", id },
            };
            expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(allowed);
        });
        it("should extract lmStudioModelId for lmstudio provider", () => {
            const allowList = {
                allowAll: false,
                providers: {
                    lmstudio: { allowAll: false, models: ["lmstudio-model"] },
                },
            };
            const profile = {
                apiProvider: providerIdentifiers.lmstudio,
                lmStudioModelId: "lmstudio-model",
            };
            expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(true);
        });
        it("should extract openRouterModelId for openrouter provider", () => {
            const allowList = {
                allowAll: false,
                providers: {
                    openrouter: { allowAll: false, models: ["openrouter-model"] },
                },
            };
            const profile = {
                apiProvider: providerIdentifiers.openrouter,
                openRouterModelId: "openrouter-model",
            };
            expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(true);
        });
        it("should extract requestyModelId for requesty provider", () => {
            const allowList = {
                allowAll: false,
                providers: {
                    requesty: { allowAll: false, models: ["requesty-model"] },
                },
            };
            const profile = {
                apiProvider: providerIdentifiers.requesty,
                requestyModelId: "requesty-model",
            };
            expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(true);
        });
        it("enforces the model allow-list for the fake-ai provider", () => {
            const allowList = {
                allowAll: false,
                providers: { [providerIdentifiers.fakeAi]: { allowAll: false, models: ["allowed-model"] } },
            };
            expect(ProfileValidator.isProfileAllowed({ apiProvider: providerIdentifiers.fakeAi, apiModelId: "allowed-model" }, allowList)).toBe(true);
            expect(ProfileValidator.isProfileAllowed({ apiProvider: providerIdentifiers.fakeAi, apiModelId: "other-model" }, allowList)).toBe(false);
        });
        it("enforces the model allow-list for retired providers using legacy model ID precedence", () => {
            // The removed local switch returned `undefined` for retired providers, so they
            // could only pass via a provider-level `allowAll`. `getModelId()` resolves them
            // through the legacy `modelIdKeys` precedence, so the model list now applies.
            const allowList = {
                allowAll: false,
                providers: {
                    [retiredProviderIdentifiers.groq]: { allowAll: false, models: ["allowed-model"] },
                },
            };
            expect(ProfileValidator.isProfileAllowed({ apiProvider: retiredProviderIdentifiers.groq, requestyModelId: "allowed-model" }, allowList)).toBe(true);
            expect(ProfileValidator.isProfileAllowed({ apiProvider: retiredProviderIdentifiers.groq, requestyModelId: "other-model" }, allowList)).toBe(false);
        });
        it("fails closed when the profile does not satisfy the provider schema", () => {
            // `getModelId()` validates the profile before reading the model field, so an
            // invalid profile resolves no model. That must deny rather than bypass the
            // model allow-list.
            const profile = {
                apiProvider: providerIdentifiers.openai,
                openAiModelId: "gpt-4",
                openAiExtraBody: "{not-json",
            };
            expect(ProfileValidator.isProfileAllowed(profile, {
                allowAll: false,
                providers: { [providerIdentifiers.openai]: { allowAll: false, models: ["gpt-4"] } },
            })).toBe(false);
            // A provider-level `allowAll` still permits the profile, matching the
            // missing-model fallback.
            expect(ProfileValidator.isProfileAllowed(profile, {
                allowAll: false,
                providers: { [providerIdentifiers.openai]: { allowAll: true } },
            })).toBe(true);
        });
        it("should handle providers with undefined models list gracefully", () => {
            const allowList = {
                allowAll: false,
                providers: {
                    [providerIdentifiers.fakeAi]: { allowAll: false },
                },
            };
            const profile = {
                apiProvider: providerIdentifiers.fakeAi,
            };
            expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(false);
        });
        it("should handle empty providers object", () => {
            const allowList = {
                allowAll: false,
                providers: {},
            };
            const profile = {
                apiProvider: providerIdentifiers.openai,
                openAiModelId: "gpt-4",
            };
            expect(ProfileValidator.isProfileAllowed(profile, allowList)).toBe(false);
        });
    });
});
//# sourceMappingURL=ProfileValidator.spec.js.map