import * as vscode from "vscode";
import { DEFAULT_BROWSER_SETTINGS } from "@roo-code/types";
import { defaultModeSlug } from "../../shared/modes";
import { buildApiHandler } from "../../api";
import { disposeApiHandler } from "../../api/dispose-api-handler";
import { SYSTEM_PROMPT } from "../prompts/system";
import { MultiSearchReplaceDiffStrategy } from "../diff/strategies/multi-search-replace";
import { Package } from "../../shared/package";
// Upper bound on the preview's wait for lazily loaded model metadata. The
// preview is a user-triggered UI action: some model-catalog fetchers (e.g.
// OpenRouter's bare axios GET) have no request timeout, so a hung endpoint
// must not block it indefinitely. On timeout we degrade to the handler's
// fallback metadata — the same degradation a rejected fetch produces — and
// the next preview re-attempts after the (persistent) cache refreshes.
const PREVIEW_MODEL_FETCH_TIMEOUT_MS = 5_000;
export const generateSystemPrompt = async (provider, message) => {
    const { apiConfiguration, customModePrompts, customInstructions, mcpEnabled, experiments, language, enableSubfolderRules, disabledTools, browserToolEnabled, } = await provider.getState();
    const diffStrategy = new MultiSearchReplaceDiffStrategy();
    const cwd = provider.cwd;
    const mode = message.mode ?? defaultModeSlug;
    const customModes = await provider.customModesManager.getCustomModes();
    const rooIgnoreInstructions = provider.getCurrentTask()?.rooIgnoreController?.getInstructions();
    // Create a temporary API handler to fetch the full model info for the preview.
    // This avoids relying on an active Cline instance which might not exist during preview.
    // The full ModelInfo flows into SYSTEM_PROMPT so the preview honors
    // excludedTools/includedTools exactly like the runtime path.
    // ensureModelFetched() must be awaited before reading getModel().info:
    // router providers discover model metadata over the network, and reading the
    // info beforehand would build the preview from fallback metadata with different
    // tool guidance than the runtime path (which fetches before tool construction).
    let modelInfo;
    let tempApiHandler;
    try {
        tempApiHandler = buildApiHandler(apiConfiguration);
        // A failed OR stalled metadata fetch degrades to the handler's fallback
        // metadata (mirroring Task.safeEnsureModelFetched) rather than dropping
        // model guidance entirely, so the preview keeps matching the runtime
        // prompt's failure semantics. The controller's signal makes the handler's
        // waiter settle when the bound expires or this call ends, instead of
        // leaving it pending on the shared catalog fetch. Promise.race attaches
        // handlers to both inputs, so the fetch rejecting after the timeout is
        // already considered handled — no extra .catch is needed here.
        let timeoutId;
        const controller = new AbortController();
        try {
            await Promise.race([
                tempApiHandler.ensureModelFetched?.(controller.signal),
                new Promise((resolve) => {
                    timeoutId = setTimeout(() => {
                        controller.abort();
                        resolve();
                    }, PREVIEW_MODEL_FETCH_TIMEOUT_MS);
                }),
            ]);
        }
        catch (error) {
            console.error("Error fetching model metadata for system prompt preview:", error);
        }
        finally {
            clearTimeout(timeoutId);
            controller.abort();
        }
        modelInfo = tempApiHandler.getModel().info;
    }
    catch (error) {
        console.error("Error reading model info for system prompt preview:", error);
    }
    finally {
        try {
            disposeApiHandler(tempApiHandler);
        }
        catch (error) {
            console.error("Error disposing the system prompt preview's API handler:", error);
        }
    }
    const systemPrompt = await SYSTEM_PROMPT(provider.context, cwd, false, // supportsComputerUse — browser removed
    mcpEnabled ? provider.getMcpHub() : undefined, diffStrategy, mode, customModePrompts, customModes, customInstructions, experiments, language, rooIgnoreInstructions, {
        todoListEnabled: apiConfiguration?.todoListEnabled ?? true,
        browserToolEnabled: browserToolEnabled ?? DEFAULT_BROWSER_SETTINGS.browserToolEnabled,
        useAgentRules: vscode.workspace.getConfiguration(Package.name).get("useAgentRules") ?? true,
        enableSubfolderRules: enableSubfolderRules ?? false,
        newTaskRequireTodos: vscode.workspace
            .getConfiguration(Package.name)
            .get("newTaskRequireTodos", false),
        isStealthModel: modelInfo?.isStealthModel,
    }, undefined, // todoList
    undefined, // modelId
    provider.getSkillsManager(), disabledTools, modelInfo);
    return systemPrompt;
};
//# sourceMappingURL=generateSystemPrompt.js.map