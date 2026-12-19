import { retiredProviderIdentifiers } from "@roo-code/types";
import { t } from "../../i18n";
export const LEGACY_ROO_PROVIDER = retiredProviderIdentifiers.roo;
const ROUTER_REMOVAL_I18N_KEY = "common:errors.roo.routerRemoved";
const ROUTER_REMOVAL_DEFAULT_MESSAGE = "Roo Code Router has been removed. Please select and configure a different provider.";
const ROUTER_SIGN_IN_UNAVAILABLE_I18N_KEY = "common:info.roo.signInUnavailable";
const ROUTER_SIGN_IN_UNAVAILABLE_DEFAULT_MESSAGE = "Roo Code Cloud sign-in is currently unavailable. Configure another provider to continue.";
function getLocalizedMessage(key, defaultValue) {
    const translated = t(key, { defaultValue });
    return translated === key ? defaultValue : translated;
}
export const getRouterRemovalMessage = () => getLocalizedMessage(ROUTER_REMOVAL_I18N_KEY, ROUTER_REMOVAL_DEFAULT_MESSAGE);
export const getRouterUnavailableSignInMessage = () => getLocalizedMessage(ROUTER_SIGN_IN_UNAVAILABLE_I18N_KEY, ROUTER_SIGN_IN_UNAVAILABLE_DEFAULT_MESSAGE);
export const ROUTER_REMOVAL_IMPORT_WARNING = "Roo Code Router was removed. The imported profile was downgraded and needs to be reconfigured.";
export function isLegacyRooConfig(value) {
    return (typeof value === "object" &&
        value !== null &&
        value.apiProvider === LEGACY_ROO_PROVIDER);
}
export function downgradeLegacyRooConfig(config) {
    if (!isLegacyRooConfig(config)) {
        return { config: config, migrated: false };
    }
    const { apiProvider: _apiProvider, apiModelId: _apiModelId, rooApiKey: _rooApiKey, ...rest } = config;
    return {
        config: rest,
        migrated: true,
    };
}
//# sourceMappingURL=routerRemoval.js.map