import * as vscode from "vscode";
import { modes, defaultModeSlug, getModeBySlug, getModeSelection } from "../../shared/modes";
import { formatLanguage } from "../../shared/language";
import { isEmpty } from "../../utils/object";
import { CodeIndexManagerRegistry } from "../../services/code-index/code-index-manager-registry";
import { resolveEffectiveToolPolicy } from "./tools/effective-tool-policy";
import { getRulesSection, getSystemInfoSection, getObjectiveSection, getSharedToolUseSection, getToolUseGuidelinesSection, getCapabilitiesSection, getModesSection, addCustomInstructions, markdownFormattingSection, getSkillsSection, } from "./sections";
// Helper function to get prompt component, filtering out empty objects
export function getPromptComponent(customModePrompts, mode) {
    const component = customModePrompts?.[mode];
    // Return undefined if component is empty
    if (isEmpty(component)) {
        return undefined;
    }
    return component;
}
async function generatePrompt(context, cwd, _supportsComputerUse, mode, mcpHub, _diffStrategy, promptComponent, customModeConfigs, globalCustomInstructions, experiments, language, rooIgnoreInstructions, settings, _todoList, _modelId, skillsManager, disabledTools, modelInfo, failures) {
    if (!context) {
        throw new Error("Extension context is required for generating system prompt");
    }
    const { roleDefinition, baseInstructions } = getModeSelection(mode, promptComponent, customModeConfigs);
    const codeIndexManager = CodeIndexManagerRegistry.getOrCreate(context, cwd);
    // Resolve the single, request-scoped effective tool policy ONCE, then have every
    // prompt section and the MCP short-circuit derive from it. This is the one source of
    // truth shared by prompt generation, API tool construction, runtime validation, and
    // preview, so the prose never advertises a tool the model cannot actually call.
    const policy = resolveEffectiveToolPolicy({
        mode,
        customModes: customModeConfigs,
        mcpHub,
        disabledTools,
        modelInfo,
        experiments,
        todoListEnabled: settings?.todoListEnabled,
        browserToolEnabled: settings?.browserToolEnabled,
        hasActiveSubagents: settings?.hasActiveSubagents,
        hasBackgroundCommands: settings?.hasBackgroundCommands,
        hasTruncatedCommandOutput: settings?.hasTruncatedCommandOutput,
        codeIndexManager,
    });
    const [modesSection, skillsSection] = await Promise.all([
        getModesSection(context),
        getSkillsSection(skillsManager, mode, policy),
    ]);
    // Tools catalog is not included in the system prompt.
    const toolsCatalog = "";
    const basePrompt = `${roleDefinition}

${markdownFormattingSection()}

${getSharedToolUseSection()}${toolsCatalog}

${getToolUseGuidelinesSection(policy)}

${getCapabilitiesSection(policy)}

${modesSection}
${skillsSection ? `\n${skillsSection}` : ""}
${getRulesSection(cwd, settings, policy)}

${getSystemInfoSection(cwd, policy)}

${getObjectiveSection(policy)}

${await addCustomInstructions(baseInstructions, globalCustomInstructions || "", cwd, mode, {
        language: language ?? formatLanguage(vscode.env.language),
        rooIgnoreInstructions,
        settings,
        failures,
    })}`;
    return basePrompt;
}
export const SYSTEM_PROMPT = async (context, cwd, supportsComputerUse, mcpHub, diffStrategy, mode = defaultModeSlug, customModePrompts, customModes, globalCustomInstructions, experiments, language, rooIgnoreInstructions, settings, todoList, modelId, skillsManager, disabledTools, modelInfo, failures) => {
    if (!context) {
        throw new Error("Extension context is required for generating system prompt");
    }
    // Check if it's a custom mode
    const promptComponent = getPromptComponent(customModePrompts, mode);
    // Get full mode config from custom modes or fall back to built-in modes
    const currentMode = getModeBySlug(mode, customModes) || modes.find((m) => m.slug === mode) || modes[0];
    return generatePrompt(context, cwd, supportsComputerUse, currentMode.slug, mcpHub, diffStrategy, promptComponent, customModes, globalCustomInstructions, experiments, language, rooIgnoreInstructions, settings, todoList, modelId, skillsManager, disabledTools, modelInfo, failures);
};
//# sourceMappingURL=system.js.map