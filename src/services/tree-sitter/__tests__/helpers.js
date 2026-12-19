import { parseSourceCodeDefinitionsForFile, setMinComponentLines } from "..";
import * as fs from "fs/promises";
import * as path from "path";
import tsxQuery from "../queries/tsx";
import { Parser, Language } from "web-tree-sitter";
import { loadTestGrammar } from "./wasm";
vi.mock("fs/promises");
export const mockedFs = vi.mocked(fs);
vi.mock("../../../utils/fs", () => ({
    fileExistsAtPath: vi.fn().mockImplementation(() => Promise.resolve(true)),
}));
vi.mock("../languageParser", () => ({
    loadRequiredLanguageParsers: vi.fn(),
}));
// Global debug flag - read from environment variable or default to 0
export const DEBUG = process.env.DEBUG ? parseInt(process.env.DEBUG, 10) : 0;
// Debug function to conditionally log messages
export const debugLog = (message, ...args) => {
    if (DEBUG) {
        console.debug(message, ...args);
    }
};
// Store the initialized TreeSitter for reuse
let initializedTreeSitter = null;
// Function to initialize tree-sitter
export async function initializeTreeSitter() {
    if (!initializedTreeSitter) {
        // Initialize directly using the default export or the module itself
        await Parser.init();
        initializedTreeSitter = { Parser, Language };
    }
    return initializedTreeSitter;
}
// Test helper for parsing source code definitions
export async function testParseSourceCodeDefinitions(testFilePath, content, options = {}) {
    // Set minimum component lines to 0 for tests
    setMinComponentLines(0);
    // Set default options
    const wasmFile = options.wasmFile || "tree-sitter-tsx.wasm";
    const queryString = options.queryString || tsxQuery;
    const extKey = options.extKey || "tsx";
    // Clear any previous mocks and set up fs mock
    vi.clearAllMocks();
    vi.mock("fs/promises");
    fs.readFile.mockResolvedValue(content);
    // Get the mock function
    const { loadRequiredLanguageParsers } = await import("../languageParser");
    const mockedLoadRequiredLanguageParsers = loadRequiredLanguageParsers;
    // Initialize TreeSitter and create a real parser
    const { Parser } = await initializeTreeSitter();
    const parser = new Parser();
    // Load language and configure parser
    const lang = await loadTestGrammar(path.basename(wasmFile));
    parser.setLanguage(lang);
    // Create a real query
    const query = lang.query(queryString);
    // Set up our language parser with real parser and query
    const mockLanguageParser = {};
    mockLanguageParser[extKey] = { parser, query };
    // Configure the mock to return our parser
    mockedLoadRequiredLanguageParsers.mockResolvedValue(mockLanguageParser);
    // Call the function under test
    const result = await parseSourceCodeDefinitionsForFile(testFilePath);
    // Verify loadRequiredLanguageParsers was called with the expected file path
    expect(mockedLoadRequiredLanguageParsers).toHaveBeenCalledWith([testFilePath]);
    expect(mockedLoadRequiredLanguageParsers).toHaveBeenCalled();
    debugLog(`Result:\n${result}`);
    return result;
}
// Helper function to inspect tree structure
export async function inspectTreeStructure(content, language = "typescript") {
    const { Parser } = await initializeTreeSitter();
    const parser = new Parser();
    const lang = await loadTestGrammar(`tree-sitter-${language}.wasm`);
    parser.setLanguage(lang);
    // Parse the content
    const tree = parser.parse(content);
    // Print the tree structure
    debugLog(`TREE STRUCTURE (${language}):\n${tree?.rootNode.toString()}`);
    return tree?.rootNode.toString() || "";
}
//# sourceMappingURL=helpers.js.map