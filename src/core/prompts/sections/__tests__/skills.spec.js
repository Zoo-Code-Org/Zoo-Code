import { getSkillsSection } from "../skills";
/** Build a policy advertising `tools` as logically available. */
function policyFor(tools) {
    return {
        tools: new Set(tools),
        hasMcpGroup: false,
        hasMcpTools: false,
        hasMcpResources: false,
    };
}
describe("getSkillsSection", () => {
    it("should emit <available_skills> XML with name, description, and location", async () => {
        const mockSkillsManager = {
            getSkillsForMode: vi.fn().mockReturnValue([
                {
                    name: "pdf-processing",
                    description: "Extracts text & tables from PDFs",
                    path: "/abs/path/pdf-processing/SKILL.md",
                    source: "global",
                },
            ]),
        };
        const result = await getSkillsSection(mockSkillsManager, "code", policyFor(["skill"]));
        expect(result).toContain("<available_skills>");
        expect(result).toContain("</available_skills>");
        expect(result).toContain("<skill>");
        expect(result).toContain("<name>pdf-processing</name>");
        // Ensure XML escaping for '&'
        expect(result).toContain("<description>Extracts text &amp; tables from PDFs</description>");
        // For filesystem-based agents, location should be the absolute path to SKILL.md
        expect(result).toContain("<location>/abs/path/pdf-processing/SKILL.md</location>");
    });
    it("should return empty string when skillsManager or currentMode is missing", async () => {
        await expect(getSkillsSection(undefined, "code", policyFor(["skill"]))).resolves.toBe("");
        await expect(getSkillsSection({ getSkillsForMode: vi.fn() }, undefined, policyFor(["skill"]))).resolves.toBe("");
    });
    it("should return empty string when the skill tool is disabled", async () => {
        const mockSkillsManager = {
            getSkillsForMode: vi.fn().mockReturnValue([
                {
                    name: "pdf-processing",
                    description: "Extracts text & tables from PDFs",
                    path: "/abs/path/pdf-processing/SKILL.md",
                    source: "global",
                },
            ]),
        };
        await expect(getSkillsSection(mockSkillsManager, "code", policyFor([]))).resolves.toBe("");
    });
});
//# sourceMappingURL=skills.spec.js.map