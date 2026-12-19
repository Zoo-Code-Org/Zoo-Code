import * as vscode from "vscode";
import { EditorUtils } from "../../integrations/editor/EditorUtils";
import { CodeActionProvider } from "../CodeActionProvider";
vi.mock("../../i18n", () => ({
    t: vi.fn((key) => {
        const translations = {
            "common:codeActions.explain": "Explain with Zoo Code",
            "common:codeActions.fix": "Fix with Zoo Code",
            "common:codeActions.improve": "Improve with Zoo Code",
            "common:codeActions.addToContext": "Add to Zoo Code",
        };
        return translations[key] || key;
    }),
}));
vi.mock("vscode", () => ({
    CodeAction: vi.fn().mockImplementation(function (title, kind) {
        return {
            title,
            kind,
            command: undefined,
        };
    }),
    CodeActionKind: {
        QuickFix: { value: "quickfix" },
        RefactorRewrite: { value: "refactor.rewrite" },
    },
    Range: vi.fn().mockImplementation(function (startLine, startChar, endLine, endChar) {
        return {
            start: { line: startLine, character: startChar },
            end: { line: endLine, character: endChar },
        };
    }),
    DiagnosticSeverity: {
        Error: 0,
        Warning: 1,
        Information: 2,
        Hint: 3,
    },
    CodeActionTriggerKind: {
        Invoke: 0,
    },
    workspace: {
        getConfiguration: vi.fn().mockReturnValue({
            get: vi.fn().mockReturnValue(true),
        }),
    },
}));
vi.mock("../../integrations/editor/EditorUtils", () => ({
    EditorUtils: {
        getEffectiveRange: vi.fn(),
        getFilePath: vi.fn(),
        hasIntersectingRange: vi.fn(),
        createDiagnosticData: vi.fn(),
    },
}));
describe("CodeActionProvider", () => {
    let provider;
    let mockDocument;
    let mockRange;
    let mockContext;
    beforeEach(() => {
        provider = new CodeActionProvider();
        // Document double provides getText, lineAt, lineCount, and uri.fsPath.
        mockDocument = {
            getText: vi.fn(),
            lineAt: vi.fn(),
            lineCount: 10,
            uri: { fsPath: "/test/file.ts" },
        };
        mockRange = new vscode.Range(0, 0, 0, 10);
        mockContext = { diagnostics: [], triggerKind: vscode.CodeActionTriggerKind.Invoke, only: undefined };
        EditorUtils.getEffectiveRange.mockReturnValue({
            range: mockRange,
            text: "test code",
        });
        EditorUtils.getFilePath.mockReturnValue("/test/file.ts");
        EditorUtils.hasIntersectingRange.mockReturnValue(true);
        EditorUtils.createDiagnosticData.mockImplementation((d) => {
            return d;
        });
    });
    describe("provideCodeActions", () => {
        it("should provide explain, improve, fix logic, and add to context actions by default", () => {
            const actions = provider.provideCodeActions(mockDocument, mockRange, mockContext);
            expect(actions).toHaveLength(3);
            expect(actions[0].title).toBe("Add to Zoo Code");
            expect(actions[1].title).toBe("Explain with Zoo Code");
            expect(actions[2].title).toBe("Improve with Zoo Code");
        });
        it("should provide fix action instead of fix logic when diagnostics exist", () => {
            mockContext = {
                ...mockContext,
                diagnostics: [{ message: "test error", severity: vscode.DiagnosticSeverity.Error, range: mockRange }],
            };
            const actions = provider.provideCodeActions(mockDocument, mockRange, mockContext);
            expect(actions).toHaveLength(2);
            expect(actions.some((a) => a.title === "Fix with Zoo Code")).toBe(true);
            expect(actions.some((a) => a.title === "Add to Zoo Code")).toBe(true);
        });
        it("should return empty array when no effective range", () => {
            ;
            EditorUtils.getEffectiveRange.mockReturnValue(null);
            const actions = provider.provideCodeActions(mockDocument, mockRange, mockContext);
            expect(actions).toEqual([]);
        });
        it("should return empty array when enableCodeActions is disabled", () => {
            // Mock the configuration to return false for enableCodeActions
            const mockGet = vi.fn().mockReturnValue(false);
            const mockGetConfiguration = vi.fn().mockReturnValue({
                get: mockGet,
            });
            vscode.workspace.getConfiguration.mockReturnValue(mockGetConfiguration());
            const actions = provider.provideCodeActions(mockDocument, mockRange, mockContext);
            expect(actions).toEqual([]);
            expect(vscode.workspace.getConfiguration).toHaveBeenCalledWith("zoo-code");
            expect(mockGet).toHaveBeenCalledWith("enableCodeActions", true);
        });
        it("should handle errors gracefully", () => {
            const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(function () { });
            // Reset the workspace mock to return true for enableCodeActions
            const mockGet = vi.fn().mockReturnValue(true);
            const mockGetConfiguration = vi.fn().mockReturnValue({
                get: mockGet,
            });
            vscode.workspace.getConfiguration.mockReturnValue(mockGetConfiguration());
            EditorUtils.getEffectiveRange.mockImplementation(function () {
                throw new Error("Test error");
            });
            const actions = provider.provideCodeActions(mockDocument, mockRange, mockContext);
            expect(actions).toEqual([]);
            expect(consoleErrorSpy).toHaveBeenCalledWith("Error providing code actions:", expect.any(Error));
            consoleErrorSpy.mockRestore();
        });
    });
});
//# sourceMappingURL=CodeActionProvider.spec.js.map