import { applyAdaptiveReasoningMetadata, applyAdaptiveThinkingBudget, resolveAdaptiveReasoningEffort, resolveAdaptiveThinkingBudget, } from "../auto-reasoning";
describe("resolveAdaptiveReasoningEffort", () => {
    const modelWithLevels = {
        supportsReasoningEffort: ["disable", "low", "high", "max"],
    };
    it("returns undefined when the user explicitly selected or disabled reasoning", () => {
        expect(resolveAdaptiveReasoningEffort({
            apiConfiguration: { enableReasoningEffort: true, reasoningEffort: "max" },
            modelInfo: modelWithLevels,
            mode: "auto",
            messages: [{ role: "user", content: "hi" }],
        })).toBeUndefined();
        expect(resolveAdaptiveReasoningEffort({
            apiConfiguration: { enableReasoningEffort: false },
            modelInfo: modelWithLevels,
            mode: "debug",
            messages: [{ role: "user", content: "debug this error" }],
        })).toBeUndefined();
    });
    it("returns undefined when the model does not support reasoning effort", () => {
        expect(resolveAdaptiveReasoningEffort({
            apiConfiguration: {},
            modelInfo: { supportsReasoningEffort: false },
            mode: "auto",
            messages: [{ role: "user", content: "plan architecture" }],
        })).toBeUndefined();
    });
    it("keeps adaptive reasoning active when reasoning is enabled but no explicit effort is stored", () => {
        expect(resolveAdaptiveReasoningEffort({
            apiConfiguration: { enableReasoningEffort: true },
            modelInfo: modelWithLevels,
            mode: "auto",
            messages: [{ role: "user", content: "What does this file export?" }],
        })).toBe("low");
    });
    it("picks low for simple short questions in auto/code/ask modes", () => {
        const messages = [{ role: "user", content: "What does this file export?" }];
        expect(resolveAdaptiveReasoningEffort({
            apiConfiguration: {},
            modelInfo: modelWithLevels,
            mode: "auto",
            messages,
        })).toBe("low");
    });
    it("escalates to high for deep modes, complex prompts, Russian problem keywords, or tool errors", () => {
        expect(resolveAdaptiveReasoningEffort({
            apiConfiguration: {},
            modelInfo: modelWithLevels,
            mode: "architect",
            messages: [{ role: "user", content: "Review this" }],
        })).toBe("high");
        expect(resolveAdaptiveReasoningEffort({
            apiConfiguration: {},
            modelInfo: modelWithLevels,
            mode: "auto",
            messages: [{ role: "user", content: "почини баг почему падает тест" }],
        })).toBe("high");
        expect(resolveAdaptiveReasoningEffort({
            apiConfiguration: {},
            modelInfo: modelWithLevels,
            mode: "auto",
            messages: [
                { role: "user", content: "Check files" },
                { role: "assistant", content: [{ type: "tool_use", id: "1", name: "execute_command", input: {} }] },
                {
                    role: "user",
                    content: [
                        {
                            type: "tool_result",
                            tool_use_id: "1",
                            content: "Command failed: exit code 1",
                            is_error: true,
                        },
                    ],
                },
            ],
        })).toBe("high");
    });
    it.each([
        "Исправь ошибку в модуле",
        "Нужна оптимизация запросов",
        "Помоги с архитектурой сервиса",
        "Сделай рефакторинга старых функций",
        "Разбери миграции базы",
    ])("escalates to high for Russian inflected complexity keyword: %s", (content) => {
        expect(resolveAdaptiveReasoningEffort({
            apiConfiguration: {},
            modelInfo: modelWithLevels,
            mode: "auto",
            messages: [{ role: "user", content }],
        })).toBe("high");
    });
    it("clamps adaptive selection to levels accepted by the model", () => {
        expect(resolveAdaptiveReasoningEffort({
            apiConfiguration: {},
            modelInfo: { supportsReasoningEffort: ["minimal", "medium", "high"] },
            mode: "auto",
            messages: [{ role: "user", content: "Quick check" }],
        })).toBe("minimal");
    });
    it("uses medium for moderate routine turns instead of jumping straight to high", () => {
        const moderateMessages = [
            { role: "user", content: "Line 1\nLine 2\nLine 3\nLine 4" },
        ];
        expect(resolveAdaptiveReasoningEffort({
            apiConfiguration: {},
            modelInfo: { supportsReasoningEffort: ["low", "medium", "high"] },
            mode: "code",
            messages: moderateMessages,
        })).toBe("medium");
    });
    it("does not escalate to high when a successful fetch_url or read_file mentions words like error or failure", () => {
        expect(resolveAdaptiveReasoningEffort({
            apiConfiguration: {},
            modelInfo: { supportsReasoningEffort: ["low", "medium", "high"] },
            mode: "code",
            messages: [
                { role: "user", content: "Check PR comments" },
                { role: "assistant", content: [{ type: "tool_use", id: "1", name: "fetch_url", input: {} }] },
                {
                    role: "user",
                    content: [
                        {
                            type: "tool_result",
                            tool_use_id: "1",
                            content: '{"conclusion":"failure","body":"fixed an error in test"}',
                        },
                    ],
                },
            ],
        })).toBe("low");
    });
    it("ignores attached @file and @git-changes blocks when gauging user prompt complexity", () => {
        const bigFile = "[read_file for 'src/App.tsx']\n" + "const debugErrorRefactor = true\n".repeat(40);
        expect(resolveAdaptiveReasoningEffort({
            apiConfiguration: {},
            modelInfo: { supportsReasoningEffort: ["low", "medium", "high"] },
            mode: "code",
            messages: [
                {
                    role: "user",
                    content: [
                        {
                            type: "text",
                            text: "Check padding in 'src/App.tsx'\n\n<git_working_state>\nerror refactor\n</git_working_state>",
                        },
                        { type: "text", text: bigFile },
                    ],
                },
            ],
        })).toBe("low");
    });
    it("escalates to high on internal noToolsUsed recovery retries", () => {
        expect(resolveAdaptiveReasoningEffort({
            apiConfiguration: {},
            modelInfo: { supportsReasoningEffort: ["low", "medium", "high"] },
            mode: "auto",
            messages: [
                { role: "user", content: "What does this file export?" },
                { role: "assistant", content: "It exports foo." },
                {
                    role: "user",
                    content: "[ERROR] You did not use a tool in your previous response! Please retry with a tool use.",
                },
            ],
        })).toBe("high");
    });
    it("keeps at least medium (or high when medium is absent) for models whose default effort is high or max", () => {
        expect(resolveAdaptiveReasoningEffort({
            apiConfiguration: {},
            modelInfo: {
                supportsReasoningEffort: ["disable", "low", "high", "max"],
                reasoningEffort: "high",
            },
            mode: "auto",
            messages: [{ role: "user", content: "hi" }],
        })).toBe("high");
        expect(resolveAdaptiveReasoningEffort({
            apiConfiguration: {},
            modelInfo: {
                supportsReasoningEffort: ["low", "medium", "high"],
                reasoningEffort: "max",
            },
            mode: "code",
            messages: [{ role: "user", content: "hi" }],
        })).toBe("medium");
    });
    it("applies adaptive metadata only when reasoning effort is Auto", () => {
        expect(applyAdaptiveReasoningMetadata({}, { reasoningEffort: "low" })).toEqual({ reasoningEffort: "low" });
        expect(applyAdaptiveReasoningMetadata({ reasoningEffort: "high" }, { reasoningEffort: "low" })).toEqual({
            reasoningEffort: "high",
        });
        expect(applyAdaptiveReasoningMetadata({ enableReasoningEffort: false }, { reasoningEffort: "low" })).toEqual({
            enableReasoningEffort: false,
        });
    });
    it("scales hybrid thinking budget models when Auto is active and modelMaxThinkingTokens is unset", () => {
        const budgetModel = { supportsReasoningBudget: true };
        expect(resolveAdaptiveReasoningEffort({
            apiConfiguration: { enableReasoningEffort: true },
            modelInfo: budgetModel,
            mode: "auto",
            messages: [{ role: "user", content: "What does this file do?" }],
        })).toBe("low");
        expect(resolveAdaptiveReasoningEffort({
            apiConfiguration: { enableReasoningEffort: true, modelMaxThinkingTokens: 4096 },
            modelInfo: budgetModel,
            mode: "auto",
            messages: [{ role: "user", content: "What does this file do?" }],
        })).toBeUndefined();
        expect(resolveAdaptiveThinkingBudget("low", 64_000)).toBe(2048);
        expect(resolveAdaptiveThinkingBudget("medium", 64_000)).toBe(8192);
        expect(resolveAdaptiveThinkingBudget("high", 64_000)).toBe(16384);
        expect(resolveAdaptiveThinkingBudget("high", 8192)).toBe(Math.floor(8192 * 0.8));
        expect(applyAdaptiveThinkingBudget({ enableReasoningEffort: true }, budgetModel, { reasoningEffort: "low" }, 64_000, 16_384)).toBe(2048);
        expect(applyAdaptiveThinkingBudget({ enableReasoningEffort: true, modelMaxThinkingTokens: 12_000 }, budgetModel, { reasoningEffort: "low" }, 64_000, 12_000)).toBe(12_000);
    });
});
//# sourceMappingURL=auto-reasoning.spec.js.map