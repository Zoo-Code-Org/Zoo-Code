import { stripUnsupportedStrictKeywords } from "../../../../../api/transform/strict-tool-schema";
import { getNativeTools } from "..";
describe("native tool strict schema subset", () => {
    const tools = getNativeTools({ mcpLoad: true }).filter((tool) => tool.type === "function");
    it.each(tools.map((tool) => [tool.function.name, tool]))("keeps %s within the portable strict subset", (_name, tool) => {
        expect(stripUnsupportedStrictKeywords(tool.function.parameters)).toEqual(tool.function.parameters);
    });
});
//# sourceMappingURL=strict-schema-subset.spec.js.map