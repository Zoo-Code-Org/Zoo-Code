import { getAllModesWithPrompts } from "../../../shared/modes";
export async function getModesSection(context) {
    // Get all modes with their overrides from extension state
    const allModes = await getAllModesWithPrompts(context);
    const modesContent = `====

MODES

- These are the currently available modes:
${allModes
        .map((mode) => {
        let description;
        if (mode.whenToUse && mode.whenToUse.trim() !== "") {
            // Use whenToUse as the primary description, indenting subsequent lines for readability
            description = mode.whenToUse.replace(/\n/g, "\n    ");
        }
        else {
            // Fallback to the first sentence of roleDefinition if whenToUse is not available
            description = mode.roleDefinition.split(".")[0];
        }
        return `  * "${mode.name}" mode (${mode.slug}) - ${description}`;
    })
        .join("\n")}`;
    return modesContent;
}
//# sourceMappingURL=modes.js.map