import * as vscode from "vscode";
import { Package } from "../../../shared/package";
const DEFAULT_TIMEOUT_SECONDS = 600;
const MIN_TIMEOUT_SECONDS = 1;
const MAX_TIMEOUT_SECONDS = 3600;
function isValidTimeout(value) {
    return typeof value === "number" && !isNaN(value) && value >= MIN_TIMEOUT_SECONDS && value <= MAX_TIMEOUT_SECONDS;
}
export function getApiRequestTimeout() {
    const configTimeout = vscode.workspace
        .getConfiguration(Package.name)
        .get("apiRequestTimeout", DEFAULT_TIMEOUT_SECONDS);
    const seconds = isValidTimeout(configTimeout) ? configTimeout : DEFAULT_TIMEOUT_SECONDS;
    return Math.round(seconds * 1000);
}
//# sourceMappingURL=timeout-config.js.map