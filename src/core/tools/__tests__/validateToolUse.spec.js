// npx vitest run src/core/tools/__tests__/validateToolUse.spec.ts
import { toolNamesSchema } from "@roo-code/types";
import { modes } from "../../../shared/modes";
import { TOOL_GROUPS } from "../../../shared/tools";
import { buildToolRequirements } from "../../prompts/tools/effective-tool-policy";
import { validateToolUse, isToolAllowedForMode } from "../validateToolUse";
const codeMode = modes.find((m) => m.slug === "code")?.slug || "code";
const architectMode = modes.find((m) => m.slug === "architect")?.slug || "architect";
const askMode = modes.find((m) => m.slug === "ask")?.slug || "ask";
describe("mode-validator", () => {
    describe("isToolAllowedForMode", () => {
        describe("code mode", () => {
            it("allows all code mode tools", () => {
                // Code mode has all groups
                Object.entries(TOOL_GROUPS).forEach(([_, config]) => {
                    config.tools.forEach((tool) => {
                        expect(isToolAllowedForMode(tool, codeMode, [])).toBe(true);
                    });
                });
            });
            it("disallows unknown tools", () => {
                expect(isToolAllowedForMode("unknown_tool", codeMode, [])).toBe(false);
            });
        });
        describe("architect mode", () => {
            it("allows configured tools", () => {
                // Architect mode has read and mcp groups
                const architectTools = [...TOOL_GROUPS.read.tools, ...TOOL_GROUPS.mcp.tools];
                architectTools.forEach((tool) => {
                    expect(isToolAllowedForMode(tool, architectMode, [])).toBe(true);
                });
            });
        });
        describe("ask mode", () => {
            it("allows configured tools", () => {
                // Ask mode has read and mcp groups
                const askTools = [...TOOL_GROUPS.read.tools, ...TOOL_GROUPS.mcp.tools];
                askTools.forEach((tool) => {
                    expect(isToolAllowedForMode(tool, askMode, [])).toBe(true);
                });
            });
        });
        describe("custom modes", () => {
            it("allows codebase search in a read-only mode without manager readiness input", () => {
                const mode = {
                    slug: "read-only",
                    name: "Read only",
                    roleDefinition: "Read the codebase",
                    groups: ["read"],
                };
                expect(isToolAllowedForMode(toolNamesSchema.enum.codebase_search, mode.slug, [mode])).toBe(true);
            });
            it("rejects codebase search in a command-only mode", () => {
                const mode = {
                    slug: "command-only",
                    name: "Command only",
                    roleDefinition: "Run commands without read tools",
                    groups: ["command"],
                };
                expect(isToolAllowedForMode(toolNamesSchema.enum.codebase_search, mode.slug, [mode])).toBe(false);
            });
            it("allows tools from custom mode configuration", () => {
                const customModes = [
                    {
                        slug: "custom-mode",
                        name: "Custom Mode",
                        roleDefinition: "Custom role",
                        groups: ["read", "edit"],
                    },
                ];
                // Should allow tools from read and edit groups
                expect(isToolAllowedForMode("read_file", "custom-mode", customModes)).toBe(true);
                expect(isToolAllowedForMode("write_to_file", "custom-mode", customModes)).toBe(true);
                // Should not allow tools from other groups
                expect(isToolAllowedForMode("execute_command", "custom-mode", customModes)).toBe(false);
            });
            it("allows custom mode to override built-in mode", () => {
                const customModes = [
                    {
                        slug: codeMode,
                        name: "Custom Code Mode",
                        roleDefinition: "Custom role",
                        groups: ["read"],
                    },
                ];
                // Should allow tools from read group
                expect(isToolAllowedForMode("read_file", codeMode, customModes)).toBe(true);
                // Should not allow tools from other groups
                expect(isToolAllowedForMode("write_to_file", codeMode, customModes)).toBe(false);
            });
            it("respects tool requirements in custom modes", () => {
                const customModes = [
                    {
                        slug: "custom-mode",
                        name: "Custom Mode",
                        roleDefinition: "Custom role",
                        groups: ["edit"],
                    },
                ];
                const requirements = { apply_diff: false };
                // Should respect disabled requirement even if tool group is allowed
                expect(isToolAllowedForMode("apply_diff", "custom-mode", customModes, requirements)).toBe(false);
                // Should allow other edit tools
                expect(isToolAllowedForMode("write_to_file", "custom-mode", customModes, requirements)).toBe(true);
            });
        });
        describe("dynamic MCP tools", () => {
            it("allows dynamic MCP tools when mcp group is in mode groups", () => {
                // Code mode has mcp group, so dynamic MCP tools should be allowed
                expect(isToolAllowedForMode("mcp_context7_resolve-library-id", codeMode, [])).toBe(true);
                expect(isToolAllowedForMode("mcp_serverName_toolName", codeMode, [])).toBe(true);
            });
            it("disallows dynamic MCP tools when mcp group is not in mode groups", () => {
                const customModes = [
                    {
                        slug: "no-mcp-mode",
                        name: "No MCP Mode",
                        roleDefinition: "Custom role",
                        groups: ["read", "edit"],
                    },
                ];
                // Custom mode without mcp group should not allow dynamic MCP tools
                expect(isToolAllowedForMode("mcp_context7_resolve-library-id", "no-mcp-mode", customModes)).toBe(false);
                expect(isToolAllowedForMode("mcp_serverName_toolName", "no-mcp-mode", customModes)).toBe(false);
            });
            it("allows dynamic MCP tools in custom mode with mcp group", () => {
                const customModes = [
                    {
                        slug: "custom-mcp-mode",
                        name: "Custom MCP Mode",
                        roleDefinition: "Custom role",
                        groups: ["read", "mcp"],
                    },
                ];
                expect(isToolAllowedForMode("mcp_context7_resolve-library-id", "custom-mcp-mode", customModes)).toBe(true);
            });
        });
        describe("tool requirements", () => {
            it("respects tool requirements when provided", () => {
                const requirements = { apply_diff: false };
                expect(isToolAllowedForMode("apply_diff", codeMode, [], requirements)).toBe(false);
                const enabledRequirements = { apply_diff: true };
                expect(isToolAllowedForMode("apply_diff", codeMode, [], enabledRequirements)).toBe(true);
            });
            it("allows tools when their requirements are not specified", () => {
                const requirements = { some_other_tool: true };
                expect(isToolAllowedForMode("apply_diff", codeMode, [], requirements)).toBe(true);
            });
            it("handles undefined and empty requirements", () => {
                expect(isToolAllowedForMode("apply_diff", codeMode, [], undefined)).toBe(true);
                expect(isToolAllowedForMode("apply_diff", codeMode, [], {})).toBe(true);
            });
            it("prioritizes requirements over mode configuration", () => {
                const requirements = { apply_diff: false };
                // Even in code mode which allows all tools, disabled requirement should take precedence
                expect(isToolAllowedForMode("apply_diff", codeMode, [], requirements)).toBe(false);
            });
            it("prioritizes requirements over ALWAYS_AVAILABLE_TOOLS", () => {
                // Tools in ALWAYS_AVAILABLE_TOOLS (switch_mode, new_task, etc.) should still
                // be blockable via toolRequirements / disabledTools
                const requirements = { switch_mode: false, new_task: false, attempt_completion: false };
                expect(isToolAllowedForMode("switch_mode", codeMode, [], requirements)).toBe(false);
                expect(isToolAllowedForMode("new_task", codeMode, [], requirements)).toBe(false);
                expect(isToolAllowedForMode("attempt_completion", codeMode, [], requirements)).toBe(false);
            });
        });
    });
    describe("validateToolUse", () => {
        it("throws error for unknown/invalid tools", () => {
            // Unknown tools should throw with a specific "Unknown tool" error
            expect(() => validateToolUse("unknown_tool", "architect", [])).toThrow('Unknown tool "unknown_tool". This tool does not exist.');
        });
        it("throws error for disallowed tools in architect mode", () => {
            // execute_command is a valid tool but not allowed in architect mode
            expect(() => validateToolUse("execute_command", "architect", [])).toThrow('Tool "execute_command" is not allowed in architect mode.');
        });
        it("blocks mode-disallowed tools even if a provider declared them", () => {
            // Gemini may receive all tool declarations for history compatibility, so
            // execution-time validation must remain the final mode restriction guard.
            expect(() => validateToolUse("write_to_file", askMode, [])).toThrow('Tool "write_to_file" is not allowed in ask mode.');
        });
        it("does not throw for allowed tools in architect mode", () => {
            expect(() => validateToolUse("read_file", "architect", [])).not.toThrow();
        });
        it("throws error when tool requirement is not met", () => {
            const requirements = { apply_diff: false };
            expect(() => validateToolUse("apply_diff", codeMode, [], requirements)).toThrow('Tool "apply_diff" is not allowed in code mode.');
        });
        it("does not throw when tool requirement is met", () => {
            const requirements = { apply_diff: true };
            expect(() => validateToolUse("apply_diff", codeMode, [], requirements)).not.toThrow();
        });
        it("handles undefined requirements gracefully", () => {
            expect(() => validateToolUse("apply_diff", codeMode, [], undefined)).not.toThrow();
        });
        it("blocks tool when disabledTools is converted to toolRequirements", () => {
            const disabledTools = ["execute_command", "search_files"];
            const toolRequirements = disabledTools.reduce((acc, tool) => {
                acc[tool] = false;
                return acc;
            }, {});
            expect(() => validateToolUse("execute_command", codeMode, [], toolRequirements)).toThrow('Tool "execute_command" is not allowed in code mode.');
            expect(() => validateToolUse("search_files", codeMode, [], toolRequirements)).toThrow('Tool "search_files" is not allowed in code mode.');
        });
        it("allows non-disabled tools when disabledTools is converted to toolRequirements", () => {
            const disabledTools = ["execute_command"];
            const toolRequirements = disabledTools.reduce((acc, tool) => {
                acc[tool] = false;
                return acc;
            }, {});
            expect(() => validateToolUse("read_file", codeMode, [], toolRequirements)).not.toThrow();
            expect(() => validateToolUse("write_to_file", codeMode, [], toolRequirements)).not.toThrow();
        });
        it("handles empty disabledTools array converted to toolRequirements", () => {
            const disabledTools = [];
            const toolRequirements = disabledTools.reduce((acc, tool) => {
                acc[tool] = false;
                return acc;
            }, {});
            expect(() => validateToolUse("execute_command", codeMode, [], toolRequirements)).not.toThrow();
        });
    });
});
describe("buildToolRequirements ↔ validator agreement", () => {
    // The prompt advertises the tool set computed from the same disabledTools/modelInfo
    // inputs that `buildToolRequirements` turns into the requirements map `validateToolUse`
    // consumes. Driving real builder output through the real validator pins that agreement
    // on the path execution actually takes, not just between two maps.
    /** A ModelInfo carrying only the schema-required fields, plus optional profile exclusions. */
    const model = (excludedTools) => ({
        contextWindow: 100_000,
        supportsPromptCache: true,
        ...(excludedTools ? { excludedTools } : {}),
    });
    it("leaves attempt_completion callable when neither list names it", () => {
        const requirements = buildToolRequirements(undefined, model());
        expect(isToolAllowedForMode("attempt_completion", codeMode, [], requirements)).toBe(true);
        expect(() => validateToolUse("attempt_completion", codeMode, [], requirements)).not.toThrow();
    });
    it("keeps attempt_completion callable when only disabledTools names it", () => {
        // The completion tool has no coherent disabled state, so the builder's
        // protocol partition must strip this entry out of the requirements map.
        const requirements = buildToolRequirements(["attempt_completion"], model());
        expect(isToolAllowedForMode("attempt_completion", codeMode, [], requirements)).toBe(true);
        expect(() => validateToolUse("attempt_completion", codeMode, [], requirements)).not.toThrow();
    });
    it("rejects attempt_completion when only the model profile excludes it", () => {
        const requirements = buildToolRequirements(undefined, model(["attempt_completion"]));
        expect(isToolAllowedForMode("attempt_completion", codeMode, [], requirements)).toBe(false);
        expect(() => validateToolUse("attempt_completion", codeMode, [], requirements)).toThrow('Tool "attempt_completion" is not allowed in code mode.');
    });
    it("rejects attempt_completion when both lists name it", () => {
        // A model-profile exclusion declares provider capability, a mechanism the
        // user-disable exemption deliberately does not cover, so its veto stands
        // even though the identical disabledTools entry is ignored.
        const requirements = buildToolRequirements(["attempt_completion"], model(["attempt_completion"]));
        expect(isToolAllowedForMode("attempt_completion", codeMode, [], requirements)).toBe(false);
        expect(() => validateToolUse("attempt_completion", codeMode, [], requirements)).toThrow('Tool "attempt_completion" is not allowed in code mode.');
    });
    it("still blocks an always-available sibling disabled through the real builder", () => {
        // The exemption covers the protocol tool only; its always-available siblings
        // must remain blockable when the disable flows through the real builder.
        const requirements = buildToolRequirements(["switch_mode"], model());
        expect(isToolAllowedForMode("switch_mode", codeMode, [], requirements)).toBe(false);
        expect(() => validateToolUse("switch_mode", codeMode, [], requirements)).toThrow('Tool "switch_mode" is not allowed in code mode.');
    });
    it("still blocks an ordinary tool disabled through the real builder", () => {
        const requirements = buildToolRequirements(["execute_command"], model());
        expect(isToolAllowedForMode("execute_command", codeMode, [], requirements)).toBe(false);
        expect(() => validateToolUse("execute_command", codeMode, [], requirements)).toThrow('Tool "execute_command" is not allowed in code mode.');
    });
});
//# sourceMappingURL=validateToolUse.spec.js.map