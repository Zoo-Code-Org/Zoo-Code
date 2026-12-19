import { elixirQuery } from "../queries";
import { testParseSourceCodeDefinitions, debugLog } from "./helpers";
import sampleElixirContent from "./fixtures/sample-elixir";
// Elixir test options
const elixirOptions = {
    language: "elixir",
    wasmFile: "tree-sitter-elixir.wasm",
    queryString: elixirQuery,
    extKey: "ex",
};
// Mock file system operations
vi.mock("fs/promises");
// Mock loadRequiredLanguageParsers
vi.mock("../languageParser", () => ({
    loadRequiredLanguageParsers: vi.fn(),
}));
// Mock fileExistsAtPath to return true for our test paths
vi.mock("../../../utils/fs", () => ({
    fileExistsAtPath: vi.fn().mockImplementation(function () {
        return Promise.resolve(true);
    }),
}));
describe("parseSourceCodeDefinitionsForFile with Elixir", () => {
    let parseResult = "";
    beforeAll(async () => {
        // Cache parse result for all tests
        parseResult = (await testParseSourceCodeDefinitions("/test/file.ex", sampleElixirContent, elixirOptions));
        debugLog("Elixir Parse Result:", parseResult);
    });
    beforeEach(() => {
        vi.clearAllMocks();
    });
    it("should parse module definitions", () => {
        expect(parseResult).toMatch(/\d+--\d+ \| defmodule TestModuleDefinition do/);
        expect(parseResult).toMatch(/\d+--\d+ \| defmodule TestBehaviourDefinition do/);
        expect(parseResult).toMatch(/\d+--\d+ \| defmodule TestModuleDefinitionTest do/);
        debugLog("Module definitions found:", parseResult.match(/defmodule[\s\S]*?end/g));
    });
    it("should parse function definitions", () => {
        expect(parseResult).toMatch(/\d+--\d+ \| {3}def test_function_definition/);
        expect(parseResult).toMatch(/\d+--\d+ \| {3}def test_pipeline_definition/);
        expect(parseResult).toMatch(/\d+--\d+ \| {3}def test_comprehension_definition/);
        expect(parseResult).toMatch(/\d+--\d+ \| {3}def test_sigil_definition/);
        debugLog("Function definitions found:", parseResult.match(/def[\s\S]*?end/g));
    });
    it("should parse macro definitions", () => {
        expect(parseResult).toMatch(/\d+--\d+ \| {3}defmacro test_macro_definition/);
        debugLog("Macro definitions found:", parseResult.match(/defmacro[\s\S]*?end/g));
    });
    it("should parse protocol implementations", () => {
        expect(parseResult).toMatch(/\d+--\d+ \| {3}defimpl String\.Chars/);
        debugLog("Protocol implementations found:", parseResult.match(/defimpl[\s\S]*?end/g));
    });
    it("should parse behaviour callbacks", () => {
        expect(parseResult).toMatch(/\d+--\d+ \| {3}@callback test_behaviour_callback/);
        debugLog("Behaviour callbacks found:", parseResult.match(/@callback[\s\S]*?\)/g));
    });
    it("should parse struct definitions", () => {
        expect(parseResult).toMatch(/\d+--\d+ \| {3}defstruct \[/);
        debugLog("Struct definitions found:", parseResult.match(/defstruct[\s\S]*?\]/g));
    });
    it("should parse guard definitions", () => {
        expect(parseResult).toMatch(/\d+--\d+ \| {3}defguard test_guard_definition/);
        debugLog("Guard definitions found:", parseResult.match(/defguard[\s\S]*?end/g));
    });
    it("should parse module attributes", () => {
        expect(parseResult).toMatch(/\d+--\d+ \| {3}@test_attribute_definition/);
        expect(parseResult).toMatch(/\d+--\d+ \| @moduledoc/);
        debugLog("Module attributes found:", parseResult.match(/@[\s\S]*?\]/g));
    });
    it("should parse test definitions", () => {
        expect(parseResult).toMatch(/\d+--\d+ \| {3}test "test_definition"/);
        debugLog("Test definitions found:", parseResult.match(/test[\s\S]*?end/g));
    });
});
//# sourceMappingURL=parseSourceCodeDefinitions.elixir.spec.js.map