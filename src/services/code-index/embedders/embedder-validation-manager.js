import { TelemetryService } from "@roo-code/telemetry";
import { TelemetryEventName } from "@roo-code/types";
import { t } from "../../../i18n";
export class EmbedderValidationManager {
    async validateEmbedder(embedder) {
        try {
            return await embedder.validateConfiguration();
        }
        catch (error) {
            TelemetryService.instance.captureEvent(TelemetryEventName.CODE_INDEX_ERROR, {
                error: error instanceof Error ? error.message : String(error),
                stack: error instanceof Error ? error.stack : undefined,
                location: "validateEmbedder",
            });
            return {
                valid: false,
                error: error instanceof Error ? error.message : t("embeddings:validation.configurationError"),
            };
        }
    }
}
//# sourceMappingURL=embedder-validation-manager.js.map