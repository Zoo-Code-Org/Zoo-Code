/**
 * Build the model-facing reason string for an automatic denial.
 *
 * Hardcoded English, matching the existing `formatResponse` precedent: these
 * strings go to the model, not the chat UI (chat rows stay i18n'd). The text
 * deliberately never suggests asking the user — in hands-free mode that would
 * invite `ask_followup_question` and defeat the purpose of the feature.
 */
export function buildAutoDenyReason(detail) {
    switch (detail.kind) {
        case "denylist":
            return `Command \`${detail.command ?? "(unknown)"}\` matches denied prefix \`${detail.pattern ?? "(unknown)"}\`.`;
        case "not_allowlisted":
            return `Command \`${detail.command ?? "(unknown)"}\` is not on the command allowlist.`;
        case "dangerous_substitution":
            return "Command contains shell expansions (${...} forms, process substitution, and similar) that are never auto-approved. Choose an approved command without shell expansions.";
        case "malformed_command":
            return detail.parseError ?? "Command contains a shell syntax error.";
        case "dcg": {
            const base = `Destructive Command Guard denied the command: ${detail.dcgReason ?? "no reason provided"}`;
            return detail.dcgRuleId ? `${base} (Rule: ${detail.dcgRuleId})` : base;
        }
        case "guard_unavailable":
            return `Command \`${detail.command ?? "(unknown)"}\` was not executed: the Destructive Command Guard is enabled but supplied no verdict, which is an internal guard-state inconsistency, not a policy denial. You may retry the same command.`;
    }
}
//# sourceMappingURL=autoDenyReason.js.map