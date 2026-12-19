// npx vitest run src/api/transform/__tests__/reasoning.spec.ts
import { geminiModels, vertexModels, } from "@roo-code/types";
import { providerIdentifiers } from "@roo-code/types/provider-identifiers";
import { getOpenRouterReasoning, getAnthropicReasoning, getAnthropicProviderReasoning, getOpenAiReasoning, getRooReasoning, getGeminiReasoning, isGeminiThinkingLevel, } from "../reasoning";
describe("reasoning.ts", () => {
    const baseModel = {
        contextWindow: 16000,
        supportsPromptCache: true,
    };
    const baseSettings = {};
    const baseOptions = {
        model: baseModel,
        reasoningBudget: 1000,
        reasoningEffort: "medium",
        settings: baseSettings,
    };
    describe("getOpenRouterReasoning", () => {
        it("should return reasoning budget params when model has requiredReasoningBudget", () => {
            const modelWithRequired = {
                ...baseModel,
                requiredReasoningBudget: true,
            };
            const options = { ...baseOptions, model: modelWithRequired };
            const result = getOpenRouterReasoning(options);
            expect(result).toEqual({ max_tokens: 1000 });
        });
        it("should return reasoning budget params when model supports reasoning budget and setting is enabled", () => {
            const modelWithSupported = {
                ...baseModel,
                supportsReasoningBudget: true,
            };
            const settingsWithEnabled = {
                enableReasoningEffort: true,
            };
            const options = {
                ...baseOptions,
                model: modelWithSupported,
                settings: settingsWithEnabled,
            };
            const result = getOpenRouterReasoning(options);
            expect(result).toEqual({ max_tokens: 1000 });
        });
        it("should return reasoning effort params when model supports reasoning effort and has effort in settings", () => {
            const modelWithSupported = {
                ...baseModel,
                supportsReasoningEffort: true,
            };
            const settingsWithEffort = {
                reasoningEffort: "high",
            };
            const options = {
                ...baseOptions,
                model: modelWithSupported,
                settings: settingsWithEffort,
                reasoningEffort: "high",
            };
            const result = getOpenRouterReasoning(options);
            expect(result).toEqual({ effort: "high" });
        });
        it("should return reasoning effort params when model has reasoningEffort property", () => {
            const modelWithEffort = {
                ...baseModel,
                reasoningEffort: "medium",
            };
            const options = { ...baseOptions, model: modelWithEffort };
            const result = getOpenRouterReasoning(options);
            expect(result).toEqual({ effort: "medium" });
        });
        it("should return undefined when model has no reasoning capabilities", () => {
            const result = getOpenRouterReasoning(baseOptions);
            expect(result).toBeUndefined();
        });
        it("should prioritize reasoning budget over reasoning effort", () => {
            const hybridModel = {
                ...baseModel,
                supportsReasoningBudget: true,
                reasoningEffort: "high",
            };
            const settingsWithBoth = {
                enableReasoningEffort: true,
                reasoningEffort: "low",
            };
            const options = {
                ...baseOptions,
                model: hybridModel,
                settings: settingsWithBoth,
            };
            const result = getOpenRouterReasoning(options);
            expect(result).toEqual({ max_tokens: 1000 });
        });
        it("should handle undefined reasoningBudget", () => {
            const modelWithRequired = {
                ...baseModel,
                requiredReasoningBudget: true,
            };
            const optionsWithoutBudget = {
                ...baseOptions,
                model: modelWithRequired,
                reasoningBudget: undefined,
            };
            const result = getOpenRouterReasoning(optionsWithoutBudget);
            expect(result).toEqual({ max_tokens: undefined });
        });
        it("should handle undefined reasoningEffort", () => {
            const modelWithEffort = {
                ...baseModel,
                reasoningEffort: "medium",
            };
            const optionsWithoutEffort = {
                ...baseOptions,
                model: modelWithEffort,
                reasoningEffort: undefined,
            };
            const result = getOpenRouterReasoning(optionsWithoutEffort);
            // When reasoningEffort is undefined, the function should return undefined
            expect(result).toBeUndefined();
        });
        it("should handle all reasoning effort values including minimal", () => {
            const efforts = ["minimal", "low", "medium", "high"];
            efforts.forEach((effort) => {
                const modelWithEffort = {
                    ...baseModel,
                    supportsReasoningEffort: true,
                };
                const settingsWithEffort = {
                    reasoningEffort: effort,
                };
                const options = {
                    ...baseOptions,
                    model: modelWithEffort,
                    settings: settingsWithEffort,
                    reasoningEffort: effort,
                };
                const result = getOpenRouterReasoning(options);
                // All effort values including "minimal" should be passed through
                expect(result).toEqual({ effort });
            });
        });
        it("should handle minimal reasoning effort specifically", () => {
            const modelWithSupported = {
                ...baseModel,
                supportsReasoningEffort: true,
            };
            const settingsWithEffort = {
                reasoningEffort: "minimal",
            };
            const options = {
                ...baseOptions,
                model: modelWithSupported,
                settings: settingsWithEffort,
                reasoningEffort: "minimal",
            };
            const result = getOpenRouterReasoning(options);
            // "minimal" should be passed through to OpenRouter
            expect(result).toEqual({ effort: "minimal" });
        });
        it("should handle minimal reasoning effort from settings", () => {
            const modelWithSupported = {
                ...baseModel,
                supportsReasoningEffort: true,
            };
            const settingsWithMinimal = {
                reasoningEffort: "minimal",
            };
            const options = {
                ...baseOptions,
                model: modelWithSupported,
                settings: settingsWithMinimal,
                reasoningEffort: "minimal",
            };
            const result = getOpenRouterReasoning(options);
            // "minimal" should be passed through to OpenRouter
            expect(result).toEqual({ effort: "minimal" });
        });
        it("should handle zero reasoningBudget", () => {
            const modelWithRequired = {
                ...baseModel,
                requiredReasoningBudget: true,
            };
            const optionsWithZeroBudget = {
                ...baseOptions,
                model: modelWithRequired,
                reasoningBudget: 0,
            };
            const result = getOpenRouterReasoning(optionsWithZeroBudget);
            expect(result).toEqual({ max_tokens: 0 });
        });
        it("should not use reasoning budget when supportsReasoningBudget is true but enableReasoningEffort is false", () => {
            const modelWithSupported = {
                ...baseModel,
                supportsReasoningBudget: true,
            };
            const settingsWithDisabled = {
                enableReasoningEffort: false,
            };
            const options = {
                ...baseOptions,
                model: modelWithSupported,
                settings: settingsWithDisabled,
            };
            const result = getOpenRouterReasoning(options);
            expect(result).toBeUndefined();
        });
        it("should not use reasoning effort when supportsReasoningEffort is true but no effort is specified", () => {
            const modelWithSupported = {
                ...baseModel,
                supportsReasoningEffort: true,
            };
            const options = {
                ...baseOptions,
                model: modelWithSupported,
                settings: {},
                reasoningEffort: undefined,
            };
            const result = getOpenRouterReasoning(options);
            expect(result).toBeUndefined();
        });
    });
    describe("getAnthropicReasoning", () => {
        it("should return reasoning budget params when model has requiredReasoningBudget", () => {
            const modelWithRequired = {
                ...baseModel,
                requiredReasoningBudget: true,
            };
            const options = { ...baseOptions, model: modelWithRequired };
            const result = getAnthropicReasoning(options);
            expect(result).toEqual({
                type: "enabled",
                budget_tokens: 1000,
            });
        });
        it("should return reasoning budget params when model supports reasoning budget and setting is enabled", () => {
            const modelWithSupported = {
                ...baseModel,
                supportsReasoningBudget: true,
            };
            const settingsWithEnabled = {
                enableReasoningEffort: true,
            };
            const options = {
                ...baseOptions,
                model: modelWithSupported,
                settings: settingsWithEnabled,
            };
            const result = getAnthropicReasoning(options);
            expect(result).toEqual({
                type: "enabled",
                budget_tokens: 1000,
            });
        });
        it("should return undefined when model has no reasoning budget capability", () => {
            const result = getAnthropicReasoning(baseOptions);
            expect(result).toBeUndefined();
        });
        it("should return undefined when supportsReasoningBudget is true but enableReasoningEffort is false", () => {
            const modelWithSupported = {
                ...baseModel,
                supportsReasoningBudget: true,
            };
            const settingsWithDisabled = {
                enableReasoningEffort: false,
            };
            const options = {
                ...baseOptions,
                model: modelWithSupported,
                settings: settingsWithDisabled,
            };
            const result = getAnthropicReasoning(options);
            expect(result).toBeUndefined();
        });
        it("should handle undefined reasoningBudget with non-null assertion", () => {
            const modelWithRequired = {
                ...baseModel,
                requiredReasoningBudget: true,
            };
            const optionsWithoutBudget = {
                ...baseOptions,
                model: modelWithRequired,
                reasoningBudget: undefined,
            };
            const result = getAnthropicReasoning(optionsWithoutBudget);
            expect(result).toEqual({
                type: "enabled",
                budget_tokens: undefined,
            });
        });
        it("should handle zero reasoningBudget", () => {
            const modelWithRequired = {
                ...baseModel,
                requiredReasoningBudget: true,
            };
            const optionsWithZeroBudget = {
                ...baseOptions,
                model: modelWithRequired,
                reasoningBudget: 0,
            };
            const result = getAnthropicReasoning(optionsWithZeroBudget);
            expect(result).toEqual({
                type: "enabled",
                budget_tokens: 0,
            });
        });
        it("should handle large reasoningBudget values", () => {
            const modelWithRequired = {
                ...baseModel,
                requiredReasoningBudget: true,
            };
            const optionsWithLargeBudget = {
                ...baseOptions,
                model: modelWithRequired,
                reasoningBudget: 100000,
            };
            const result = getAnthropicReasoning(optionsWithLargeBudget);
            expect(result).toEqual({
                type: "enabled",
                budget_tokens: 100000,
            });
        });
        it("should not be affected by reasoningEffort parameter", () => {
            const modelWithRequired = {
                ...baseModel,
                requiredReasoningBudget: true,
            };
            const optionsWithEffort = {
                ...baseOptions,
                model: modelWithRequired,
                reasoningEffort: "high",
            };
            const result = getAnthropicReasoning(optionsWithEffort);
            expect(result).toEqual({
                type: "enabled",
                budget_tokens: 1000,
            });
        });
        it("should ignore reasoning effort capabilities for Anthropic", () => {
            const modelWithEffort = {
                ...baseModel,
                supportsReasoningEffort: true,
                reasoningEffort: "high",
            };
            const settingsWithEffort = {
                reasoningEffort: "medium",
            };
            const options = {
                ...baseOptions,
                model: modelWithEffort,
                settings: settingsWithEffort,
            };
            const result = getAnthropicReasoning(options);
            expect(result).toBeUndefined();
        });
    });
    describe("getAnthropicProviderReasoning", () => {
        // Property: each Sonnet 5.5 selection sends a supported mode, without a manual budget.
        it.each([true, false, undefined].flatMap((enabled) => [undefined, 1024, 32768].flatMap((budget) => ["claude-sonnet-5-5", "anthropic/claude-sonnet-5-5"].map((modelId) => ({
            enabled,
            budget,
            modelId,
        })))))("maps $modelId enabled=$enabled budget=$budget", ({ enabled, budget, modelId }) => {
            const result = getAnthropicProviderReasoning({
                modelId,
                model: { ...baseModel, supportsReasoningBinary: true, supportsReasoningBudget: true },
                reasoningBudget: budget,
                settings: { enableReasoningEffort: enabled },
            });
            expect(result).toEqual(enabled ? { type: "adaptive", display: "summarized" } : { type: "between_tools" });
        });
        it.each([
            "claude-sonnet-5",
            "claude-opus-5-5",
            "claude-sonnet-5-50",
            "anthropic/claude-sonnet-5-50",
            undefined,
        ])("does not apply the Sonnet 5.5 off mode to %s", (modelId) => {
            expect(getAnthropicProviderReasoning({
                modelId,
                model: { ...baseModel, supportsReasoningBinary: true },
                reasoningBudget: undefined,
                settings: { enableReasoningEffort: false },
            })).toBeUndefined();
        });
        it("should use adaptive thinking for Claude Opus 4.7 when reasoning is enabled", () => {
            const modelWithBinaryReasoning = {
                ...baseModel,
                supportsReasoningBinary: true,
            };
            const result = getAnthropicProviderReasoning({
                ...baseOptions,
                model: modelWithBinaryReasoning,
                settings: { enableReasoningEffort: true },
                reasoningBudget: undefined,
            });
            expect(result).toEqual({ type: "adaptive", display: "summarized" });
        });
        it("should omit thinking for Claude Opus 4.7 when reasoning is disabled", () => {
            const modelWithBinaryReasoning = {
                ...baseModel,
                supportsReasoningBinary: true,
            };
            const result = getAnthropicProviderReasoning({
                ...baseOptions,
                model: modelWithBinaryReasoning,
                settings: { enableReasoningEffort: false },
                reasoningBudget: undefined,
            });
            expect(result).toBeUndefined();
        });
        it("should preserve budget thinking for older Anthropic reasoning-budget models", () => {
            const modelWithBudgetReasoning = {
                ...baseModel,
                supportsReasoningBudget: true,
            };
            const result = getAnthropicProviderReasoning({
                ...baseOptions,
                model: modelWithBudgetReasoning,
                settings: { enableReasoningEffort: true },
                reasoningBudget: 1000,
            });
            expect(result).toEqual({ type: "enabled", budget_tokens: 1000 });
        });
        // Fable 5.2 enforces the thinking prefix check with a 400 error, so every
        // selection maps to adaptive thinking with the documented drop_block
        // stopgap. The reasoning toggle only controls thinking text display.
        it.each([true, false, undefined].flatMap((enabled) => [undefined, 1024, 32768].map((budget) => ({ enabled, budget }))))("maps Claude Fable 5.2 enabled=$enabled budget=$budget", ({ enabled, budget }) => {
            const result = getAnthropicProviderReasoning({
                modelId: "claude-fable-5-2",
                model: { ...baseModel, supportsReasoningBinary: true, supportsReasoningBudget: true },
                reasoningBudget: budget,
                settings: { enableReasoningEffort: enabled },
            });
            expect(result).toEqual(enabled
                ? {
                    type: "adaptive",
                    display: "summarized",
                    block_binding: { prefix_mismatch_behavior: "drop_block" },
                }
                : { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } });
        });
        it("does not add the Fable 5.2 block binding to Claude Fable 5.1", () => {
            expect(getAnthropicProviderReasoning({
                modelId: "claude-fable-5-1",
                model: { ...baseModel, supportsReasoningBinary: true, supportsReasoningBudget: true },
                reasoningBudget: undefined,
                settings: { enableReasoningEffort: true },
            })).toEqual({ type: "adaptive", display: "summarized" });
        });
    });
    describe("getOpenAiReasoning", () => {
        it("should return reasoning effort params when model supports reasoning effort and has effort in settings", () => {
            const modelWithSupported = {
                ...baseModel,
                supportsReasoningEffort: true,
            };
            const settingsWithEffort = {
                reasoningEffort: "high",
            };
            const options = {
                ...baseOptions,
                model: modelWithSupported,
                settings: settingsWithEffort,
                reasoningEffort: "high",
            };
            const result = getOpenAiReasoning(options);
            expect(result).toEqual({ reasoning_effort: "high" });
        });
        it("should return reasoning effort params when model has reasoningEffort property", () => {
            const modelWithEffort = {
                ...baseModel,
                reasoningEffort: "medium",
            };
            const options = { ...baseOptions, model: modelWithEffort };
            const result = getOpenAiReasoning(options);
            expect(result).toEqual({ reasoning_effort: "medium" });
        });
        it("should return undefined when model has no reasoning effort capability", () => {
            const result = getOpenAiReasoning(baseOptions);
            expect(result).toBeUndefined();
        });
        it("should return undefined when supportsReasoningEffort is true but no effort is specified", () => {
            const modelWithSupported = {
                ...baseModel,
                supportsReasoningEffort: true,
            };
            const options = {
                ...baseOptions,
                model: modelWithSupported,
                settings: {},
                reasoningEffort: undefined,
            };
            const result = getOpenAiReasoning(options);
            expect(result).toBeUndefined();
        });
        it("should handle undefined reasoningEffort", () => {
            const modelWithEffort = {
                ...baseModel,
                reasoningEffort: "medium",
            };
            const optionsWithoutEffort = {
                ...baseOptions,
                model: modelWithEffort,
                reasoningEffort: undefined,
            };
            const result = getOpenAiReasoning(optionsWithoutEffort);
            expect(result).toBeUndefined();
        });
        it("should handle all reasoning effort values", () => {
            const efforts = ["low", "medium", "high"];
            efforts.forEach((effort) => {
                const modelWithEffort = {
                    ...baseModel,
                    reasoningEffort: effort,
                };
                const options = { ...baseOptions, model: modelWithEffort, reasoningEffort: effort };
                const result = getOpenAiReasoning(options);
                expect(result).toEqual({ reasoning_effort: effort });
            });
        });
        it("should not be affected by reasoningBudget parameter", () => {
            const modelWithEffort = {
                ...baseModel,
                reasoningEffort: "medium",
            };
            const optionsWithBudget = {
                ...baseOptions,
                model: modelWithEffort,
                reasoningBudget: 5000,
            };
            const result = getOpenAiReasoning(optionsWithBudget);
            expect(result).toEqual({ reasoning_effort: "medium" });
        });
        it("should ignore reasoning budget capabilities for OpenAI", () => {
            const modelWithBudget = {
                ...baseModel,
                supportsReasoningBudget: true,
                requiredReasoningBudget: true,
            };
            const settingsWithEnabled = {
                enableReasoningEffort: true,
            };
            const options = {
                ...baseOptions,
                model: modelWithBudget,
                settings: settingsWithEnabled,
            };
            const result = getOpenAiReasoning(options);
            expect(result).toBeUndefined();
        });
        it("should fall back to the model default when the persisted effort is outside the capability array", () => {
            const modelWithEffortArray = {
                ...baseModel,
                supportsReasoningEffort: ["low", "high", "max"],
                reasoningEffort: "max",
            };
            const options = {
                ...baseOptions,
                model: modelWithEffortArray,
                settings: { reasoningEffort: "medium" },
                reasoningEffort: undefined,
            };
            expect(getOpenAiReasoning(options)).toEqual({ reasoning_effort: "max" });
        });
        it("should not fall back to the model default when reasoning was explicitly disabled", () => {
            const modelWithEffortArray = {
                ...baseModel,
                supportsReasoningEffort: ["low", "high", "max"],
                reasoningEffort: "max",
            };
            const options = {
                ...baseOptions,
                model: modelWithEffortArray,
                settings: { enableReasoningEffort: false, reasoningEffort: "disable" },
                reasoningEffort: undefined,
            };
            expect(getOpenAiReasoning(options)).toBeUndefined();
        });
        it("should not fall back to the model default when the persisted effort is an explicit none", () => {
            const modelWithEffortArray = {
                ...baseModel,
                supportsReasoningEffort: ["low", "high", "max"],
                reasoningEffort: "max",
            };
            const options = {
                ...baseOptions,
                model: modelWithEffortArray,
                settings: { reasoningEffort: "none" },
                reasoningEffort: undefined,
            };
            expect(getOpenAiReasoning(options)).toBeUndefined();
        });
    });
    describe("Gemini reasoning (effort models)", () => {
        describe.each([
            ["Gemini", geminiModels],
            ["Vertex", vertexModels],
        ])("new model thinking levels on %s", (_provider, catalog) => {
            const cases = [
                { id: "gemini-3.8-flash", defaultLevel: "medium", levels: ["low", "medium", "high"] },
                { id: "gemini-4-carbon", defaultLevel: "medium", levels: ["low", "medium", "high"] },
                { id: "gemini-4-hydrogen", defaultLevel: "high", levels: ["low", "medium", "high", "xhigh"] },
                { id: "gemini-4-neon", defaultLevel: "high", levels: ["low", "medium", "high", "xhigh"] },
            ];
            it.each(cases)("preserves each supported choice for $id", ({ id, levels, defaultLevel }) => {
                const model = catalog[id];
                expect(model).toBeDefined();
                for (const level of ["minimal", "low", "medium", "high", "xhigh", "disable", undefined]) {
                    const expectedLevel = level === "disable"
                        ? undefined
                        : level !== undefined && levels.includes(level)
                            ? level
                            : defaultLevel;
                    expect(getGeminiReasoning({
                        model,
                        reasoningBudget: undefined,
                        settings: { reasoningEffort: level },
                    })).toEqual(expectedLevel ? { thinkingLevel: expectedLevel, includeThoughts: true } : undefined);
                }
            });
        });
        it.each(["minimal", "low", "medium", "high", "xhigh"])("preserves the supported %s thinking level", (level) => {
            expect(isGeminiThinkingLevel(level)).toBe(true);
            expect(getGeminiReasoning({
                model: { ...baseModel, supportsReasoningEffort: [level] },
                reasoningBudget: undefined,
                settings: { reasoningEffort: level },
            })).toEqual({ thinkingLevel: level, includeThoughts: true });
        });
        it.each([undefined, null, "invalid", "disable", "XHIGH", 1])("rejects the invalid thinking level %s", (level) => {
            expect(isGeminiThinkingLevel(level)).toBe(false);
        });
        it.each(["minimal", "xhigh"])("uses the model default for unsupported %s", (level) => {
            expect(getGeminiReasoning({
                model: {
                    ...baseModel,
                    supportsReasoningEffort: ["low", "medium", "high"],
                    reasoningEffort: "medium",
                },
                reasoningBudget: undefined,
                settings: { reasoningEffort: level },
            })).toEqual({ thinkingLevel: "medium", includeThoughts: true });
        });
        it("should return thinkingLevel when effort is set to low or high and budget is not used", () => {
            const geminiModel = {
                ...baseModel,
                // Effort-only reasoning model (no budget fields)
                supportsReasoningEffort: ["low", "high"],
                reasoningEffort: "low",
            };
            const settings = {
                apiProvider: providerIdentifiers.gemini,
                enableReasoningEffort: true,
                reasoningEffort: "high",
            };
            const options = {
                model: geminiModel,
                reasoningBudget: 2048,
                reasoningEffort: "high",
                settings,
            };
            const result = getGeminiReasoning(options);
            // Budget should not be used for effort-only models
            expect(result).toEqual({ thinkingLevel: "high", includeThoughts: true });
        });
        it("should still return thinkingLevel when enableReasoningEffort is false but effort is explicitly set", () => {
            const geminiModel = {
                ...baseModel,
                // Effort-only reasoning model
                supportsReasoningEffort: ["low", "high"],
                reasoningEffort: "low",
            };
            const settings = {
                apiProvider: providerIdentifiers.gemini,
                // Even with this flag false, an explicit effort selection should win
                enableReasoningEffort: false,
                reasoningEffort: "high",
            };
            const options = {
                model: geminiModel,
                reasoningBudget: 2048,
                reasoningEffort: "high",
                settings,
            };
            const result = getGeminiReasoning(options);
            expect(result).toEqual({ thinkingLevel: "high", includeThoughts: true });
        });
        it("should return thinkingLevel for minimal effort", () => {
            const geminiModel = {
                ...baseModel,
                supportsReasoningEffort: ["minimal", "low", "medium", "high"],
                reasoningEffort: "high",
            };
            const settings = {
                apiProvider: providerIdentifiers.gemini,
                reasoningEffort: "minimal",
            };
            const options = {
                model: geminiModel,
                reasoningBudget: undefined,
                reasoningEffort: "minimal",
                settings,
            };
            const result = getGeminiReasoning(options);
            expect(result).toEqual({ thinkingLevel: "minimal", includeThoughts: true });
        });
        it("should return thinkingLevel for medium effort", () => {
            const geminiModel = {
                ...baseModel,
                supportsReasoningEffort: ["minimal", "low", "medium", "high"],
                reasoningEffort: "low",
            };
            const settings = {
                apiProvider: providerIdentifiers.gemini,
                reasoningEffort: "medium",
            };
            const options = {
                model: geminiModel,
                reasoningBudget: undefined,
                reasoningEffort: "medium",
                settings,
            };
            const result = getGeminiReasoning(options);
            expect(result).toEqual({ thinkingLevel: "medium", includeThoughts: true });
        });
        it("should handle all four Gemini thinking levels", () => {
            const levels = ["minimal", "low", "medium", "high"];
            levels.forEach((level) => {
                const geminiModel = {
                    ...baseModel,
                    supportsReasoningEffort: [
                        "minimal",
                        "low",
                        "medium",
                        "high",
                    ],
                    reasoningEffort: "low",
                };
                const settings = {
                    apiProvider: providerIdentifiers.gemini,
                    reasoningEffort: level,
                };
                const options = {
                    model: geminiModel,
                    reasoningBudget: undefined,
                    reasoningEffort: level,
                    settings,
                };
                const result = getGeminiReasoning(options);
                expect(result).toEqual({ thinkingLevel: level, includeThoughts: true });
            });
        });
        it("should return undefined for disable effort", () => {
            const geminiModel = {
                ...baseModel,
                supportsReasoningEffort: ["minimal", "low", "medium", "high"],
                reasoningEffort: "low",
            };
            const settings = {
                apiProvider: providerIdentifiers.gemini,
                reasoningEffort: "disable",
            };
            const options = {
                model: geminiModel,
                reasoningBudget: undefined,
                reasoningEffort: "disable",
                settings,
            };
            const result = getGeminiReasoning(options);
            expect(result).toBeUndefined();
        });
        it("should return undefined for none effort (invalid for Gemini)", () => {
            const geminiModel = {
                ...baseModel,
                supportsReasoningEffort: ["minimal", "low", "medium", "high"],
                reasoningEffort: "low",
            };
            const settings = {
                apiProvider: providerIdentifiers.gemini,
                reasoningEffort: "none",
            };
            const options = {
                model: geminiModel,
                reasoningBudget: undefined,
                reasoningEffort: "none",
                settings,
            };
            const result = getGeminiReasoning(options);
            // "none" is not a valid GeminiThinkingLevel, so no fallback — returns undefined
            expect(result).toBeUndefined();
        });
        it.each(["minimal", "low", "medium", "high", "xhigh"])("does not send stored %s to a budget model when reasoning is disabled", (level) => {
            expect(getGeminiReasoning({
                model: geminiModels["gemini-2.5-flash"],
                reasoningBudget: 2048,
                settings: { reasoningEffort: level, enableReasoningEffort: false },
            })).toBeUndefined();
        });
        it.each([true, false, undefined])("keeps the budget path when enabled=%s", (enabled) => {
            expect(getGeminiReasoning({
                model: geminiModels["gemini-2.5-flash"],
                reasoningBudget: 2048,
                settings: { reasoningEffort: "xhigh", enableReasoningEffort: enabled },
            })).toEqual(enabled ? { thinkingBudget: 2048, includeThoughts: true } : undefined);
        });
        it.each([true, false, undefined])("keeps array-backed xhigh when enabled=%s", (enabled) => {
            expect(getGeminiReasoning({
                model: geminiModels["gemini-4-hydrogen"],
                reasoningBudget: undefined,
                settings: { reasoningEffort: "xhigh", enableReasoningEffort: enabled },
            })).toEqual({ thinkingLevel: "xhigh", includeThoughts: true });
        });
        it.each([false, undefined])("does not send effort when support is %s", (support) => {
            expect(getGeminiReasoning({
                model: { ...baseModel, supportsReasoningEffort: support, reasoningEffort: "high" },
                reasoningBudget: undefined,
                settings: { reasoningEffort: "xhigh" },
            })).toBeUndefined();
        });
        it("should use thinkingBudget for budget-based models", () => {
            const geminiModel = {
                ...baseModel,
                supportsReasoningBudget: true,
                requiredReasoningBudget: true,
            };
            const settings = {
                apiProvider: providerIdentifiers.gemini,
                enableReasoningEffort: true,
            };
            const options = {
                model: geminiModel,
                reasoningBudget: 4096,
                reasoningEffort: "high",
                settings,
            };
            const result = getGeminiReasoning(options);
            expect(result).toEqual({ thinkingBudget: 4096, includeThoughts: true });
        });
        it("should prioritize budget over effort when model has requiredReasoningBudget", () => {
            const geminiModel = {
                ...baseModel,
                supportsReasoningBudget: true,
                requiredReasoningBudget: true,
                supportsReasoningEffort: ["minimal", "low", "medium", "high"],
            };
            const settings = {
                apiProvider: providerIdentifiers.gemini,
                enableReasoningEffort: true,
                reasoningEffort: "high",
            };
            const options = {
                model: geminiModel,
                reasoningBudget: 8192,
                reasoningEffort: "high",
                settings,
            };
            const result = getGeminiReasoning(options);
            // Budget should take precedence
            expect(result).toEqual({ thinkingBudget: 8192, includeThoughts: true });
        });
        it("should fall back to model default effort when settings.reasoningEffort is undefined", () => {
            const geminiModel = {
                ...baseModel,
                supportsReasoningEffort: ["minimal", "low", "medium", "high"],
                reasoningEffort: "medium",
            };
            const settings = {
                apiProvider: providerIdentifiers.gemini,
            };
            const options = {
                model: geminiModel,
                reasoningBudget: undefined,
                reasoningEffort: undefined,
                settings,
            };
            const result = getGeminiReasoning(options);
            expect(result).toEqual({ thinkingLevel: "medium", includeThoughts: true });
        });
        it("should fall back to model default when settings effort is not in supportsReasoningEffort array", () => {
            // Simulates gemini-3-pro-preview which only supports ["low", "high"]
            // but user has reasoningEffort: "medium" from a different model
            const geminiModel = {
                ...baseModel,
                supportsReasoningEffort: ["low", "high"],
                reasoningEffort: "low",
            };
            const settings = {
                apiProvider: providerIdentifiers.gemini,
                reasoningEffort: "medium",
            };
            const options = {
                model: geminiModel,
                reasoningBudget: undefined,
                reasoningEffort: "medium",
                settings,
            };
            const result = getGeminiReasoning(options);
            // "medium" is not in ["low", "high"], so falls back to model.reasoningEffort "low"
            expect(result).toEqual({ thinkingLevel: "low", includeThoughts: true });
        });
        it("should return undefined when unsupported effort and model default is also invalid", () => {
            const geminiModel = {
                ...baseModel,
                supportsReasoningEffort: ["low", "high"],
                // No reasoningEffort default set
            };
            const settings = {
                apiProvider: providerIdentifiers.gemini,
                reasoningEffort: "medium",
            };
            const options = {
                model: geminiModel,
                reasoningBudget: undefined,
                reasoningEffort: "medium",
                settings,
            };
            const result = getGeminiReasoning(options);
            // "medium" is not in ["low", "high"], fallback is undefined → returns undefined
            expect(result).toBeUndefined();
        });
        it("should pass through effort that IS in the supportsReasoningEffort array", () => {
            const geminiModel = {
                ...baseModel,
                supportsReasoningEffort: ["low", "high"],
                reasoningEffort: "low",
            };
            const settings = {
                apiProvider: providerIdentifiers.gemini,
                reasoningEffort: "high",
            };
            const options = {
                model: geminiModel,
                reasoningBudget: undefined,
                reasoningEffort: "high",
                settings,
            };
            const result = getGeminiReasoning(options);
            // "high" IS in ["low", "high"], so it should be used directly
            expect(result).toEqual({ thinkingLevel: "high", includeThoughts: true });
        });
        it("should skip validation when supportsReasoningEffort is boolean (not array)", () => {
            const geminiModel = {
                ...baseModel,
                supportsReasoningEffort: true,
                reasoningEffort: "low",
            };
            const settings = {
                apiProvider: providerIdentifiers.gemini,
                reasoningEffort: "medium",
            };
            const options = {
                model: geminiModel,
                reasoningBudget: undefined,
                reasoningEffort: "medium",
                settings,
            };
            const result = getGeminiReasoning(options);
            // boolean supportsReasoningEffort should not trigger array validation
            expect(result).toEqual({ thinkingLevel: "medium", includeThoughts: true });
        });
        it("should fall back to model default when settings has 'minimal' but model only supports ['low', 'high']", () => {
            const geminiModel = {
                ...baseModel,
                supportsReasoningEffort: ["low", "high"],
                reasoningEffort: "low",
            };
            const settings = {
                apiProvider: providerIdentifiers.gemini,
                reasoningEffort: "minimal",
            };
            const options = {
                model: geminiModel,
                reasoningBudget: undefined,
                reasoningEffort: "minimal",
                settings,
            };
            const result = getGeminiReasoning(options);
            // "minimal" is not in ["low", "high"], falls back to "low"
            expect(result).toEqual({ thinkingLevel: "low", includeThoughts: true });
        });
    });
    describe("Integration scenarios", () => {
        it("should handle model with requiredReasoningBudget across all providers", () => {
            const modelWithRequired = {
                ...baseModel,
                requiredReasoningBudget: true,
            };
            const options = {
                ...baseOptions,
                model: modelWithRequired,
            };
            const openRouterResult = getOpenRouterReasoning(options);
            const anthropicResult = getAnthropicReasoning(options);
            const openAiResult = getOpenAiReasoning(options);
            expect(openRouterResult).toEqual({ max_tokens: 1000 });
            expect(anthropicResult).toEqual({ type: "enabled", budget_tokens: 1000 });
            expect(openAiResult).toBeUndefined();
        });
        it("should handle model with supportsReasoningEffort across all providers", () => {
            const modelWithSupported = {
                ...baseModel,
                supportsReasoningEffort: true,
            };
            const settingsWithEffort = {
                reasoningEffort: "high",
            };
            const options = {
                ...baseOptions,
                model: modelWithSupported,
                settings: settingsWithEffort,
                reasoningEffort: "high",
            };
            const openRouterResult = getOpenRouterReasoning(options);
            const anthropicResult = getAnthropicReasoning(options);
            const openAiResult = getOpenAiReasoning(options);
            expect(openRouterResult).toEqual({ effort: "high" });
            expect(anthropicResult).toBeUndefined();
            expect(openAiResult).toEqual({ reasoning_effort: "high" });
        });
        it("should handle model with both reasoning capabilities - budget takes precedence", () => {
            const hybridModel = {
                ...baseModel,
                supportsReasoningBudget: true,
                reasoningEffort: "medium",
            };
            const settingsWithBoth = {
                enableReasoningEffort: true,
                reasoningEffort: "high",
            };
            const options = {
                ...baseOptions,
                model: hybridModel,
                settings: settingsWithBoth,
            };
            const openRouterResult = getOpenRouterReasoning(options);
            const anthropicResult = getAnthropicReasoning(options);
            const openAiResult = getOpenAiReasoning(options);
            // Budget should take precedence for OpenRouter and Anthropic
            expect(openRouterResult).toEqual({ max_tokens: 1000 });
            expect(anthropicResult).toEqual({ type: "enabled", budget_tokens: 1000 });
            // OpenAI should still use effort since it doesn't support budget
            expect(openAiResult).toEqual({ reasoning_effort: "medium" });
        });
        it("should handle empty settings", () => {
            const options = {
                ...baseOptions,
                settings: {},
            };
            const openRouterResult = getOpenRouterReasoning(options);
            const anthropicResult = getAnthropicReasoning(options);
            const openAiResult = getOpenAiReasoning(options);
            expect(openRouterResult).toBeUndefined();
            expect(anthropicResult).toBeUndefined();
            expect(openAiResult).toBeUndefined();
        });
        it("should handle undefined settings", () => {
            const options = {
                ...baseOptions,
                settings: undefined,
            };
            const openRouterResult = getOpenRouterReasoning(options);
            const anthropicResult = getAnthropicReasoning(options);
            const openAiResult = getOpenAiReasoning(options);
            expect(openRouterResult).toBeUndefined();
            expect(anthropicResult).toBeUndefined();
            expect(openAiResult).toBeUndefined();
        });
        it("should handle model with reasoningEffort property", () => {
            const modelWithEffort = {
                ...baseModel,
                reasoningEffort: "low",
            };
            const options = {
                ...baseOptions,
                model: modelWithEffort,
                reasoningEffort: "low", // Override the baseOptions reasoningEffort
            };
            const openRouterResult = getOpenRouterReasoning(options);
            const anthropicResult = getAnthropicReasoning(options);
            const openAiResult = getOpenAiReasoning(options);
            expect(openRouterResult).toEqual({ effort: "low" });
            expect(anthropicResult).toBeUndefined();
            expect(openAiResult).toEqual({ reasoning_effort: "low" });
        });
    });
    describe("Type safety", () => {
        it("should return correct types for OpenRouter reasoning params", () => {
            const modelWithRequired = {
                ...baseModel,
                requiredReasoningBudget: true,
            };
            const options = { ...baseOptions, model: modelWithRequired };
            const result = getOpenRouterReasoning(options);
            expect(result).toBeDefined();
            if (result) {
                expect(typeof result).toBe("object");
                expect("max_tokens" in result || "effort" in result || "exclude" in result).toBe(true);
            }
        });
        it("should return correct types for Anthropic reasoning params", () => {
            const modelWithRequired = {
                ...baseModel,
                requiredReasoningBudget: true,
            };
            const options = { ...baseOptions, model: modelWithRequired };
            const result = getAnthropicReasoning(options);
            expect(result).toBeDefined();
            if (result) {
                expect(result).toHaveProperty("type", "enabled");
                expect(result).toHaveProperty("budget_tokens");
            }
        });
        it("should return correct types for Anthropic provider reasoning params", () => {
            const modelWithBinaryReasoning = {
                ...baseModel,
                supportsReasoningBinary: true,
            };
            const result = getAnthropicProviderReasoning({
                ...baseOptions,
                model: modelWithBinaryReasoning,
                settings: { enableReasoningEffort: true },
                reasoningBudget: undefined,
            });
            expect(result).toEqual({ type: "adaptive", display: "summarized" });
        });
        it("should return correct types for OpenAI reasoning params", () => {
            const modelWithEffort = {
                ...baseModel,
                reasoningEffort: "medium",
            };
            const options = { ...baseOptions, model: modelWithEffort };
            const result = getOpenAiReasoning(options);
            expect(result).toBeDefined();
            if (result) {
                expect(result).toHaveProperty("reasoning_effort");
            }
        });
    });
    describe("getRooReasoning", () => {
        it("should return undefined when model does not support reasoning effort", () => {
            const options = { ...baseOptions };
            const result = getRooReasoning(options);
            expect(result).toBeUndefined();
        });
        it("should return enabled: false when enableReasoningEffort is explicitly false", () => {
            const modelWithSupported = {
                ...baseModel,
                supportsReasoningEffort: true,
            };
            const settingsWithDisabled = {
                enableReasoningEffort: false,
            };
            const options = {
                ...baseOptions,
                model: modelWithSupported,
                settings: settingsWithDisabled,
            };
            const result = getRooReasoning(options);
            expect(result).toEqual({ enabled: false });
        });
        it("should return enabled: true with effort when reasoningEffort is provided", () => {
            const modelWithSupported = {
                ...baseModel,
                supportsReasoningEffort: true,
            };
            const settingsWithEffort = {
                reasoningEffort: "high",
            };
            const options = {
                ...baseOptions,
                model: modelWithSupported,
                settings: settingsWithEffort,
                reasoningEffort: "high",
            };
            const result = getRooReasoning(options);
            expect(result).toEqual({ enabled: true, effort: "high" });
        });
        it("should return enabled: false when reasoningEffort is undefined (None selected)", () => {
            const modelWithSupported = {
                ...baseModel,
                supportsReasoningEffort: true,
            };
            const options = {
                ...baseOptions,
                model: modelWithSupported,
                settings: {},
                reasoningEffort: undefined,
            };
            const result = getRooReasoning(options);
            expect(result).toEqual({ enabled: false });
        });
        it("should omit reasoning params for minimal effort", () => {
            const modelWithSupported = {
                ...baseModel,
                supportsReasoningEffort: true,
            };
            const settingsWithMinimal = {
                reasoningEffort: "minimal",
            };
            const options = {
                ...baseOptions,
                model: modelWithSupported,
                settings: settingsWithMinimal,
                reasoningEffort: "minimal",
            };
            const result = getRooReasoning(options);
            expect(result).toBeUndefined();
        });
        it("should handle all valid reasoning effort values", () => {
            const efforts = ["low", "medium", "high"];
            efforts.forEach((effort) => {
                const modelWithSupported = {
                    ...baseModel,
                    supportsReasoningEffort: true,
                };
                const settingsWithEffort = {
                    reasoningEffort: effort,
                };
                const options = {
                    ...baseOptions,
                    model: modelWithSupported,
                    settings: settingsWithEffort,
                    reasoningEffort: effort,
                };
                const result = getRooReasoning(options);
                expect(result).toEqual({ enabled: true, effort });
            });
        });
        it("should return enabled: false when model supports reasoning but no effort is provided", () => {
            const modelWithSupported = {
                ...baseModel,
                supportsReasoningEffort: true,
            };
            const options = {
                ...baseOptions,
                model: modelWithSupported,
                settings: {},
                reasoningEffort: undefined,
            };
            const result = getRooReasoning(options);
            expect(result).toEqual({ enabled: false });
        });
    });
});
//# sourceMappingURL=reasoning.spec.js.map