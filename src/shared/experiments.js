export const EXPERIMENT_IDS = {
    PREVENT_FOCUS_DISRUPTION: "preventFocusDisruption",
    IMAGE_GENERATION: "imageGeneration",
    RUN_SLASH_COMMAND: "runSlashCommand",
    PARALLEL_TOOL_EXECUTION: "parallelToolExecution",
    DYNAMIC_THINKING_EFFORT: "dynamicThinkingEffort",
};
export const experimentConfigsMap = {
    PREVENT_FOCUS_DISRUPTION: { enabled: false },
    IMAGE_GENERATION: { enabled: false },
    RUN_SLASH_COMMAND: { enabled: false },
    // TODO: add i18n keys (settings:experimental.PARALLEL_TOOL_EXECUTION.name/.description) in the same PR that sets showInSettings: true
    PARALLEL_TOOL_EXECUTION: { enabled: false, showInSettings: false },
    DYNAMIC_THINKING_EFFORT: { enabled: false },
};
export const experimentDefault = Object.fromEntries(Object.entries(experimentConfigsMap).map(([_, config]) => [
    EXPERIMENT_IDS[_],
    config.enabled,
]));
export const experiments = {
    get: (id) => experimentConfigsMap[id],
    isEnabled: (experimentsConfig, id) => experimentsConfig[id] ?? experimentDefault[id],
};
//# sourceMappingURL=experiments.js.map