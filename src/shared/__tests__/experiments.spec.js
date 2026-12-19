// npx vitest run src/shared/__tests__/experiments.spec.ts
import { EXPERIMENT_IDS, experimentConfigsMap, experimentDefault, experiments as Experiments } from "../experiments";
describe("experiments", () => {
    describe("PREVENT_FOCUS_DISRUPTION", () => {
        it("is configured correctly", () => {
            expect(EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION).toBe("preventFocusDisruption");
            expect(experimentConfigsMap.PREVENT_FOCUS_DISRUPTION).toMatchObject({
                enabled: false,
            });
        });
    });
    describe("isEnabled", () => {
        it("returns false when experiment is not enabled", () => {
            const experiments = {
                preventFocusDisruption: false,
                imageGeneration: false,
                runSlashCommand: false,
                parallelToolExecution: false,
                dynamicThinkingEffort: false,
            };
            expect(Experiments.isEnabled(experiments, EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION)).toBe(false);
        });
        it("returns true when experiment is enabled", () => {
            const experiments = {
                preventFocusDisruption: true,
                imageGeneration: false,
                runSlashCommand: false,
                parallelToolExecution: false,
                dynamicThinkingEffort: false,
            };
            expect(Experiments.isEnabled(experiments, EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION)).toBe(true);
        });
        it("returns false when experiment is not present", () => {
            const experiments = {
                preventFocusDisruption: false,
                imageGeneration: false,
                runSlashCommand: false,
                parallelToolExecution: false,
                dynamicThinkingEffort: false,
            };
            expect(Experiments.isEnabled(experiments, EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION)).toBe(false);
        });
    });
    describe("PARALLEL_TOOL_EXECUTION", () => {
        it("is configured correctly", () => {
            expect(EXPERIMENT_IDS.PARALLEL_TOOL_EXECUTION).toBe("parallelToolExecution");
            expect(experimentConfigsMap.PARALLEL_TOOL_EXECUTION).toMatchObject({
                enabled: false,
                showInSettings: false,
            });
        });
        it("returns false by default", () => {
            expect(Experiments.isEnabled({}, "parallelToolExecution")).toBe(false);
        });
        it("returns true when enabled", () => {
            expect(Experiments.isEnabled({ parallelToolExecution: true }, "parallelToolExecution")).toBe(true);
        });
    });
    describe("DYNAMIC_THINKING_EFFORT", () => {
        it("is configured correctly", () => {
            expect(EXPERIMENT_IDS.DYNAMIC_THINKING_EFFORT).toBe("dynamicThinkingEffort");
            expect(experimentConfigsMap.DYNAMIC_THINKING_EFFORT).toMatchObject({
                enabled: false,
            });
            // Visible in the Settings panel (showInSettings defaults to true).
            expect(experimentConfigsMap.DYNAMIC_THINKING_EFFORT.showInSettings).toBeUndefined();
        });
        it("is disabled by default", () => {
            expect(experimentDefault.dynamicThinkingEffort).toBe(false);
            expect(Experiments.isEnabled({}, "dynamicThinkingEffort")).toBe(false);
        });
        it("returns true when enabled", () => {
            expect(Experiments.isEnabled({ dynamicThinkingEffort: true }, "dynamicThinkingEffort")).toBe(true);
        });
        it("returns false when explicitly disabled", () => {
            expect(Experiments.isEnabled({ dynamicThinkingEffort: false }, "dynamicThinkingEffort")).toBe(false);
        });
    });
});
//# sourceMappingURL=experiments.spec.js.map