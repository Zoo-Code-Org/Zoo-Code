import * as vscode from "vscode";
import { openFile } from "../open-file";
import { makeTextDocument, makeTextEditor, makeUri } from "../../../test-utils/vscode";
// Mock vscode module
vi.mock("vscode", () => ({
    Uri: {
        file: vi.fn((path) => ({ fsPath: path })),
    },
    workspace: {
        fs: {
            stat: vi.fn(),
            writeFile: vi.fn(),
        },
        openTextDocument: vi.fn(),
    },
    window: {
        showTextDocument: vi.fn(),
        showErrorMessage: vi.fn(),
        tabGroups: {
            all: [],
        },
        activeTextEditor: undefined,
    },
    commands: {
        executeCommand: vi.fn(),
    },
    FileType: {
        Directory: 2,
        File: 1,
    },
    Selection: vi.fn((startLine, startChar, endLine, endChar) => {
        return {
            start: { line: startLine, character: startChar },
            end: { line: endLine, character: endChar },
        };
    }),
    TabInputText: vi.fn(),
}));
// Mock utils
vi.mock("../../utils/path", () => {
    const nodePath = require("path");
    return {
        arePathsEqual: vi.fn((a, b) => a === b),
        getWorkspacePath: vi.fn(() => {
            // In tests, we need to return a consistent workspace path
            // The actual workspace is /Users/roocode/rc2 in local, but varies in CI
            const cwd = process.cwd();
            // If we're in the src directory, go up one level to get workspace root
            if (cwd.endsWith("/src")) {
                return nodePath.dirname(cwd);
            }
            return cwd;
        }),
    };
});
// Mock i18n
vi.mock("../../i18n", () => ({
    t: vi.fn((key, _params) => {
        // Return the key without namespace prefix to match actual behavior
        if (key.startsWith("common:")) {
            return key.replace("common:", "");
        }
        return key;
    }),
}));
describe("openFile", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(console, "warn").mockImplementation(() => { });
    });
    afterEach(() => {
        vi.restoreAllMocks();
    });
    describe("decodeURIComponent error handling", () => {
        it("should handle invalid URI encoding gracefully", async () => {
            const invalidPath = "test%ZZinvalid.txt"; // Invalid percent encoding
            const mockDocument = makeTextDocument({ uri: makeUri(invalidPath) });
            vi.mocked(vscode.workspace.fs.stat).mockResolvedValue({
                type: vscode.FileType.File,
                ctime: 0,
                mtime: 0,
                size: 0,
            });
            vi.mocked(vscode.workspace.openTextDocument).mockResolvedValue(mockDocument);
            vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor());
            await openFile(invalidPath);
            // Should log a warning about decode failure
            expect(console.warn).toHaveBeenCalledWith("Failed to decode file path: URIError: URI malformed. Using original path.");
            // Should still attempt to open the file with the original path
            expect(vscode.workspace.openTextDocument).toHaveBeenCalled();
            expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
        });
        it("should successfully decode valid URI-encoded paths", async () => {
            const encodedPath = "./%5Btest%5D/file.txt"; // [test] encoded
            const decodedPath = "./[test]/file.txt";
            const mockDocument = makeTextDocument({ uri: makeUri(decodedPath) });
            vi.mocked(vscode.workspace.fs.stat).mockResolvedValue({
                type: vscode.FileType.File,
                ctime: 0,
                mtime: 0,
                size: 0,
            });
            vi.mocked(vscode.workspace.openTextDocument).mockResolvedValue(mockDocument);
            vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor());
            await openFile(encodedPath);
            // Should not log any warnings
            expect(console.warn).not.toHaveBeenCalled();
            // Should use the decoded path - verify it contains the decoded brackets
            // On Windows, the path will include backslashes instead of forward slashes
            const expectedPathSegment = process.platform === "win32" ? "[test]\\file.txt" : "[test]/file.txt";
            expect(vscode.Uri.file).toHaveBeenCalledWith(expect.stringContaining(expectedPathSegment));
            expect(vscode.workspace.openTextDocument).toHaveBeenCalled();
            expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
        });
        it("should handle paths with special characters that need encoding", async () => {
            const pathWithSpecialChars = "./[brackets]/file with spaces.txt";
            const mockDocument = makeTextDocument({ uri: makeUri(pathWithSpecialChars) });
            vi.mocked(vscode.workspace.fs.stat).mockResolvedValue({
                type: vscode.FileType.File,
                ctime: 0,
                mtime: 0,
                size: 0,
            });
            vi.mocked(vscode.workspace.openTextDocument).mockResolvedValue(mockDocument);
            vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor());
            await openFile(pathWithSpecialChars);
            // Should work without errors
            expect(console.warn).not.toHaveBeenCalled();
            expect(vscode.workspace.openTextDocument).toHaveBeenCalled();
            expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
        });
        it("should handle already decoded paths without double-decoding", async () => {
            const normalPath = "./normal/file.txt";
            const mockDocument = makeTextDocument({ uri: makeUri(normalPath) });
            vi.mocked(vscode.workspace.fs.stat).mockResolvedValue({
                type: vscode.FileType.File,
                ctime: 0,
                mtime: 0,
                size: 0,
            });
            vi.mocked(vscode.workspace.openTextDocument).mockResolvedValue(mockDocument);
            vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor());
            await openFile(normalPath);
            // Should work without errors
            expect(console.warn).not.toHaveBeenCalled();
            expect(vscode.workspace.openTextDocument).toHaveBeenCalled();
            expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
        });
    });
    describe("error handling", () => {
        it("should show error message when file does not exist", async () => {
            const nonExistentPath = "./does/not/exist.txt";
            vi.mocked(vscode.workspace.fs.stat).mockRejectedValue(new Error("File not found"));
            await openFile(nonExistentPath);
            expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.could_not_open_file");
        });
        it("should handle generic errors", async () => {
            const testPath = "./test.txt";
            vi.mocked(vscode.workspace.fs.stat).mockRejectedValue("Not an Error object");
            await openFile(testPath);
            expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.could_not_open_file");
        });
    });
    describe("directory handling", () => {
        it("should reveal directories in explorer", async () => {
            const dirPath = "./components";
            vi.mocked(vscode.workspace.fs.stat).mockResolvedValue({
                type: vscode.FileType.Directory,
                ctime: 0,
                mtime: 0,
                size: 0,
            });
            await openFile(dirPath);
            expect(vscode.commands.executeCommand).toHaveBeenCalledWith("revealInExplorer", expect.objectContaining({ fsPath: expect.stringContaining("components") }));
            expect(vscode.commands.executeCommand).toHaveBeenCalledWith("list.expand");
            expect(vscode.workspace.openTextDocument).not.toHaveBeenCalled();
        });
    });
    describe("file creation", () => {
        it("should create new files when create option is true", async () => {
            const newFilePath = "./new/file.txt";
            const content = "Hello, world!";
            vi.mocked(vscode.workspace.fs.stat).mockRejectedValue(new Error("File not found"));
            vi.mocked(vscode.workspace.openTextDocument).mockResolvedValue(makeTextDocument());
            vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor());
            await openFile(newFilePath, { create: true, content });
            // On Windows, the path will include backslashes instead of forward slashes
            const expectedPathSegment = process.platform === "win32" ? "new\\file.txt" : "new/file.txt";
            expect(vscode.workspace.fs.writeFile).toHaveBeenCalledWith(expect.objectContaining({ fsPath: expect.stringContaining(expectedPathSegment) }), Buffer.from(content, "utf8"));
            expect(vscode.workspace.openTextDocument).toHaveBeenCalled();
        });
    });
});
//# sourceMappingURL=open-file.spec.js.map