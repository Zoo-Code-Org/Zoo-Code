export function selectHandoffExecutionContext(parent, requestedMode, parentMode, lockApiConfigAcrossModes, savedModeProfile) {
    if (requestedMode !== parentMode && !lockApiConfigAcrossModes && savedModeProfile?.apiConfiguration.apiProvider) {
        return {
            mode: requestedMode,
            apiConfigName: savedModeProfile.name,
            apiConfiguration: structuredClone(savedModeProfile.apiConfiguration),
        };
    }
    return {
        mode: requestedMode,
        apiConfigName: parent.apiConfigName,
        apiConfiguration: structuredClone(parent.apiConfiguration),
    };
}
export function getEffectiveTaskApiConfiguration(apiConfiguration, handoffExecutionContext) {
    return handoffExecutionContext?.apiConfiguration ?? apiConfiguration;
}
//# sourceMappingURL=providerHandoff.js.map