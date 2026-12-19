// npx vitest run core/environment/__tests__/getFullModeDetails.spec.ts
vi.mock("../../prompts/sections/custom-instructions", () => ({
    addCustomInstructions: vi.fn().mockResolvedValue("Combined instructions"),
}));
import { modes } from "../../../shared/modes";
import { addCustomInstructions } from "../../prompts/sections/custom-instructions";
import { getFullModeDetails } from "../getFullModeDetails";
describe("getFullModeDetails", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(addCustomInstructions).mockResolvedValue("Combined instructions");
    });
    it("returns base mode when no overrides exist", async () => {
        const result = await getFullModeDetails("debug");
        expect(result).toMatchObject({
            slug: "debug",
            name: "Debug",
            roleDefinition: "You are Zoo, an expert software debugger specializing in systematic problem diagnosis and resolution.",
        });
    });
    it("applies custom mode overrides", async () => {
        const customModes = [
            {
                slug: "debug",
                name: "Custom Debug",
                roleDefinition: "Custom debug role",
                groups: ["read"],
            },
        ];
        const result = await getFullModeDetails("debug", customModes);
        expect(result).toMatchObject({
            slug: "debug",
            name: "Custom Debug",
            roleDefinition: "Custom debug role",
            groups: ["read"],
        });
    });
    it("applies prompt component overrides", async () => {
        const customModePrompts = {
            debug: {
                roleDefinition: "Overridden role",
                customInstructions: "Overridden instructions",
            },
        };
        const result = await getFullModeDetails("debug", undefined, customModePrompts);
        expect(result.roleDefinition).toBe("Overridden role");
        expect(result.customInstructions).toBe("Overridden instructions");
    });
    it("combines custom instructions when cwd provided", async () => {
        const options = {
            cwd: "/test/path",
            globalCustomInstructions: "Global instructions",
            language: "en",
        };
        await getFullModeDetails("debug", undefined, undefined, options);
        expect(addCustomInstructions).toHaveBeenCalledWith(expect.any(String), "Global instructions", "/test/path", "debug", { language: "en" });
    });
    it("passes empty global instructions when cwd is provided without them", async () => {
        const result = await getFullModeDetails("debug", undefined, undefined, { cwd: "/test/path" });
        expect(addCustomInstructions).toHaveBeenCalledWith(expect.any(String), "", "/test/path", "debug", {
            language: undefined,
        });
        expect(result.customInstructions).toBe("Combined instructions");
    });
    it("falls back to first mode for non-existent mode", async () => {
        const result = await getFullModeDetails("non-existent");
        expect(result).toMatchObject({
            ...modes[0],
            // The first mode (architect) has its own customInstructions
        });
    });
});
//# sourceMappingURL=getFullModeDetails.spec.js.map