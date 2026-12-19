import stringify from "safe-stable-stringify";
import { normalizeToolRepetitionSoftLimit } from "@roo-code/types";
import { t } from "../../i18n";
/**
 * Class for detecting consecutive identical tool calls
 * to prevent the AI from getting stuck in a loop.
 *
 * Uses a two-tier system:
 * 1. Soft warning: after `softWarningLimit` identical consecutive calls, the
 *    tool is blocked and the model is asked to justify the repeat (no user
 *    involvement).
 * 2. Hard stop: after `hardStopLimit` identical consecutive calls, execution
 *    stops and the user is asked for guidance. This limit is supplied by the
 *    caller from `consecutiveMistakeLimit`, so the existing consecutive mistake
 *    limit also governs repeated identical tool calls.
 */
export class ToolRepetitionDetector {
    previousToolCallJson = null;
    consecutiveIdenticalToolCallCount = 0;
    softWarningLimit;
    hardStopLimit;
    /**
     * Creates a new ToolRepetitionDetector.
     *
     * @param softLimit The number of identical consecutive tool calls allowed
     *   before soft-blocking (asking the model to justify). 0 disables soft
     *   blocking.
     * @param hardLimit The hard stop limit, supplied by the caller from
     *   `consecutiveMistakeLimit`. The number of identical consecutive tool calls
     *   allowed before hard-stopping (asking the user). 0 disables the whole
     *   mechanism (both hard stopping and soft blocking).
     */
    constructor(softLimit = 2, hardLimit = 5) {
        this.hardStopLimit = Math.max(0, hardLimit);
        this.softWarningLimit = normalizeToolRepetitionSoftLimit(softLimit, this.hardStopLimit);
    }
    /**
     * Checks if the current tool call is identical to the previous one
     * and determines if execution should be allowed, soft-blocked, or
     * hard-blocked.
     *
     * @param currentToolCallBlock ToolUse object representing the current tool call
     * @returns A RepetitionCheckResult describing how the caller should proceed.
     */
    check(currentToolCallBlock) {
        // Serialize the block to a canonical JSON string for comparison
        const currentToolCallJson = this.serializeToolUse(currentToolCallBlock);
        // Compare with previous tool call
        if (this.previousToolCallJson === currentToolCallJson) {
            this.consecutiveIdenticalToolCallCount++;
        }
        else {
            this.consecutiveIdenticalToolCallCount = 0; // Reset to 0 for a new tool
            this.previousToolCallJson = currentToolCallJson;
        }
        // Hard stop check (0 means unlimited / disabled).
        // Checked first so it always takes precedence over the soft warning.
        if (this.hardStopLimit > 0 && this.consecutiveIdenticalToolCallCount >= this.hardStopLimit) {
            // Reset counters to allow recovery if user guides the AI past this point
            this.reset();
            return {
                action: "hard_block",
                askUser: {
                    messageKey: "mistake_limit_reached",
                    messageDetail: t("tools:toolRepetitionLimitReached", { toolName: currentToolCallBlock.name }),
                },
            };
        }
        // Soft warning check (0 means unlimited / disabled).
        // Do NOT reset the counter here so continued repetition escalates to a
        // hard stop.
        if (this.softWarningLimit > 0 && this.consecutiveIdenticalToolCallCount >= this.softWarningLimit) {
            return {
                action: "soft_block",
                message: t("tools:toolRepetitionSoftBlock", { toolName: currentToolCallBlock.name }),
            };
        }
        // Execution is allowed
        return { action: "allow" };
    }
    /**
     * Updates the soft and hard limits in place while preserving the current
     * repetition tracking state.
     *
     * This is used when the active provider profile changes during a task, so
     * the detector immediately enforces the newly configured limits without
     * discarding an in-progress repetition streak.
     *
     * @param softLimit The new soft warning limit. Negative values are treated
     *   as 0 (disabled).
     * @param hardLimit The new hard stop limit. Negative values are treated as 0
     *   (disabled).
     */
    updateLimits(softLimit, hardLimit) {
        this.hardStopLimit = Math.max(0, hardLimit);
        this.softWarningLimit = normalizeToolRepetitionSoftLimit(softLimit, this.hardStopLimit);
    }
    /**
     * Resets the internal repetition tracking state.
     */
    reset() {
        this.consecutiveIdenticalToolCallCount = 0;
        this.previousToolCallJson = null;
    }
    /**
     * Serializes a ToolUse object into a canonical JSON string for comparison
     *
     * @param toolUse The ToolUse object to serialize
     * @returns JSON string representation of the tool use with sorted parameter keys
     */
    serializeToolUse(toolUse) {
        const toolObject = {
            name: toolUse.name,
            params: toolUse.params,
        };
        // Only include nativeArgs if it has content
        if (toolUse.nativeArgs && Object.keys(toolUse.nativeArgs).length > 0) {
            toolObject.nativeArgs = toolUse.nativeArgs;
        }
        return stringify(toolObject);
    }
}
//# sourceMappingURL=ToolRepetitionDetector.js.map