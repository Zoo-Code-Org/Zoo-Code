import { buildApiHandler, disposeApiHandler } from "../api";
import { hasUsableTimeout, toSdkTimeoutMs } from "../api/providers/utils/abort-signal";
/** Default budget for one-shot completions such as prompt enhancement or task titles. */
export const DEFAULT_SINGLE_COMPLETION_TIMEOUT_MS = 60_000;
/**
 * Enhances a prompt using the configured API without creating a full Cline instance or task history.
 * This is a lightweight alternative that only uses the API's completion functionality.
 */
export async function singleCompletionHandler(apiConfiguration, promptText, options) {
    if (!promptText) {
        throw new Error("No prompt text provided");
    }
    if (!apiConfiguration || !apiConfiguration.apiProvider) {
        throw new Error("No valid API configuration provided");
    }
    const handler = buildApiHandler(apiConfiguration);
    try {
        // Check if handler supports single completions
        if (!("completePrompt" in handler)) {
            throw new Error("The selected API provider does not support prompt enhancement");
        }
        const timeoutMs = hasUsableTimeout(options?.timeoutMs)
            ? options.timeoutMs
            : DEFAULT_SINGLE_COMPLETION_TIMEOUT_MS;
        const controller = new AbortController();
        const abortFromCaller = () => controller.abort();
        if (options?.abortSignal) {
            if (options.abortSignal.aborted) {
                controller.abort();
            }
            else {
                options.abortSignal.addEventListener("abort", abortFromCaller, { once: true });
            }
        }
        let timer;
        const timeoutPromise = new Promise((_, reject) => {
            timer = setTimeout(() => {
                controller.abort();
                reject(new Error(`Completion timed out after ${Math.round(timeoutMs / 1000)}s`));
            }, timeoutMs);
        });
        try {
            const completion = handler.completePrompt(promptText, {
                ...options,
                abortSignal: controller.signal,
                timeoutMs: toSdkTimeoutMs(timeoutMs),
            });
            return await Promise.race([completion, timeoutPromise]);
        }
        finally {
            if (timer)
                clearTimeout(timer);
            options?.abortSignal?.removeEventListener("abort", abortFromCaller);
        }
    }
    finally {
        // Handlers such as VS Code LM / GitHub Copilot hold listeners that must be released.
        disposeApiHandler(handler);
    }
}
//# sourceMappingURL=single-completion-handler.js.map