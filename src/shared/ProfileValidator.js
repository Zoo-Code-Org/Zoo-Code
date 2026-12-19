import { getModelId } from "@roo-code/types";
export class ProfileValidator {
    static isProfileAllowed(profile, allowList) {
        if (allowList.allowAll) {
            return true;
        }
        if (!profile.apiProvider) {
            return false;
        }
        if (!this.isProviderAllowed(profile.apiProvider, allowList)) {
            return false;
        }
        const modelId = getModelId(profile);
        if (!modelId) {
            return allowList.providers[profile.apiProvider]?.allowAll === true;
        }
        return this.isModelAllowed(profile.apiProvider, modelId, allowList);
    }
    static isProviderAllowed(providerName, allowList) {
        if (allowList.allowAll) {
            return true;
        }
        return providerName in allowList.providers;
    }
    static isModelAllowed(providerName, modelId, allowList) {
        if (allowList.allowAll) {
            return true;
        }
        const providerAllowList = allowList.providers[providerName];
        if (!providerAllowList) {
            return false;
        }
        if (providerAllowList.allowAll) {
            return true;
        }
        return providerAllowList.models?.includes(modelId) ?? false;
    }
}
//# sourceMappingURL=ProfileValidator.js.map