import * as path from "path";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { loadRequiredLanguageParsers } from "../languageParser";
import { parseSourceCodeDefinitionsForFile } from "..";
vi.mock("../languageParser", () => ({ loadRequiredLanguageParsers: vi.fn() }));
const WASM_DIR = path.join(__dirname, "../../../node_modules/tree-sitter-wasms/out");
it.each([false, true])("releases per-file resources when capture fails=%s", async (fails) => {
    const directory = await mkdtemp(path.join(tmpdir(), "zoo-python-source-"));
    const filePath = path.join(directory, "example.py");
    const actual = await vi.importActual("../languageParser");
    const parserDeleted = vi.fn();
    const queryDeleted = vi.fn();
    const treeDeleted = vi.fn();
    vi.mocked(loadRequiredLanguageParsers).mockImplementation(async (files) => {
        const parsers = await actual.loadRequiredLanguageParsers(files, WASM_DIR);
        const { parser, query } = parsers.py;
        const deleteParser = parser.delete.bind(parser);
        parser.delete = () => {
            parserDeleted();
            deleteParser();
        };
        if (fails)
            query.captures = () => {
                throw new Error("Capture failed");
            };
        const deleteQuery = query.delete.bind(query);
        query.delete = () => {
            queryDeleted();
            deleteQuery();
        };
        const parse = parser.parse.bind(parser);
        parser.parse = (...args) => {
            const tree = parse(...args);
            if (tree) {
                const deleteTree = tree.delete.bind(tree);
                tree.delete = () => {
                    treeDeleted();
                    deleteTree();
                };
            }
            return tree;
        };
        return parsers;
    });
    try {
        await writeFile(filePath, "def example():\n    first = 1\n    second = 2\n    return first + second\n");
        const result = await parseSourceCodeDefinitionsForFile(filePath);
        expect(result).toBe(fails ? undefined : "# example.py\n1--4 | def example():\n");
        expect(parserDeleted).toHaveBeenCalledOnce();
        expect(queryDeleted).toHaveBeenCalledOnce();
        expect(treeDeleted).toHaveBeenCalledOnce();
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});
//# sourceMappingURL=resourceCleanup.spec.js.map