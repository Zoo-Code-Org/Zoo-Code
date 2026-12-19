import { t } from "../../../../i18n";
export function requireSetting(value, errorKey) {
    if (!value) {
        throw new Error(t(errorKey));
    }
    return value;
}
//# sourceMappingURL=require-setting.js.map