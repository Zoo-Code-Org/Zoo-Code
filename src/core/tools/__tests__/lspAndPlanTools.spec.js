import * as path from "path";
import * as vscode from "vscode";
import { describe, it, expect, vi, beforeEach } from "vitest";
vi.mock("vscode", () => {
    class Range {
        start;
        end;
        constructor(sl, sc, el, ec) {
            this.start = { line: sl, character: sc };
            this.end = { line: el, character: ec };
        }
    }
    class Position {
        line;
        character;
        constructor(line, character) {
            this.line = line;
            this.character = character;
        }
    }
    return {
        DiagnosticSeverity: {
            Error: 0,
            Warning: 1,
            Information: 2,
            Hint: 3,
        },
        SymbolKind: {
            Function: 11,
            Class: 4,
        },
        Range,
        Position,
        Uri: {
            file: (fsPath) => ({ scheme: "file", fsPath }),
        },
        languages: {
            getDiagnostics: vi.fn(() => []),
        },
        commands: {
            executeCommand: vi.fn(async () => []),
        },
    };
});
import { GetDiagnosticsTool } from "../GetDiagnosticsTool";
import { CodeNavigationTool } from "../CodeNavigationTool";
import { PresentPlanTool } from "../PresentPlanTool";
function makeTask(overrides = {}) {
    return {
        taskId: "t-1",
        cwd: "/workspace",
        consecutiveMistakeCount: 0,
        didToolFailInCurrentTurn: false,
        recordToolError: vi.fn(),
        say: vi.fn().mockResolvedValue(undefined),
        sayAndCreateMissingParamError: vi.fn().mockResolvedValue("missing param"),
        getTaskMode: vi.fn().mockResolvedValue("architect"),
        providerRef: new WeakRef({
            getState: vi.fn().mockResolvedValue({ customModes: [] }),
            handleModeSwitch: vi.fn().mockResolvedValue(undefined),
        }),
        ...overrides,
    };
}
describe("GetDiagnosticsTool, CodeNavigationTool, and PresentPlanTool", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });
    it("filters diagnostics by workspace bounds, .rooignore, and severity", async () => {
        vi.mocked(vscode.languages.getDiagnostics).mockReturnValue([
            [
                vscode.Uri.file(path.join("/workspace", "src/app.ts")),
                [
                    {
                        severity: vscode.DiagnosticSeverity.Error,
                        message: "Type error here",
                        source: "ts",
                        code: 2322,
                        range: new vscode.Range(9, 4, 9, 10),
                    },
                    {
                        severity: vscode.DiagnosticSeverity.Hint,
                        message: "Unused hint",
                        range: new vscode.Range(1, 0, 1, 5),
                    },
                ],
            ],
            [
                vscode.Uri.file(path.join("/workspace", ".env")),
                [
                    {
                        severity: vscode.DiagnosticSeverity.Error,
                        message: "Should be hidden",
                        range: new vscode.Range(0, 0, 0, 5),
                    },
                ],
            ],
            [
                vscode.Uri.file("/outside/other.ts"),
                [
                    {
                        severity: vscode.DiagnosticSeverity.Error,
                        message: "Outside workspace",
                        range: new vscode.Range(0, 0, 0, 5),
                    },
                ],
            ],
        ]);
        const tool = new GetDiagnosticsTool();
        const task = makeTask({
            rooIgnoreController: {
                validateAccess: vi.fn((rel) => !rel.includes(".env")),
            },
        });
        const pushToolResult = vi.fn();
        const callbacks = {
            askApproval: vi.fn().mockResolvedValue(true),
            handleError: vi.fn(),
            pushToolResult,
            toolCallId: "diag-1",
        };
        await tool.execute({ path: null, severity: "error" }, task, callbacks);
        const resultText = pushToolResult.mock.calls[0][0];
        expect(resultText).toContain("src/app.ts:10:5 [Error] [ts] (2322): Type error here");
        expect(resultText).not.toContain("Unused hint");
        expect(resultText).not.toContain("Should be hidden");
        expect(resultText).not.toContain("Outside workspace");
    });
    it("executes definition lookup via VS Code LSP and enforces workspace bounds", async () => {
        vi.mocked(vscode.commands.executeCommand).mockResolvedValue([
            {
                targetUri: vscode.Uri.file(path.join("/workspace", "src/helper.ts")),
                targetRange: new vscode.Range(14, 2, 14, 10),
                targetSelectionRange: new vscode.Range(14, 2, 14, 8),
            },
        ]);
        const tool = new CodeNavigationTool();
        const task = makeTask();
        const pushToolResult = vi.fn();
        const callbacks = {
            askApproval: vi.fn().mockResolvedValue(true),
            handleError: vi.fn(),
            pushToolResult,
            toolCallId: "nav-1",
        };
        await tool.execute({ action: "definition", path: "src/index.ts", line: 5, character: 3 }, task, callbacks);
        expect(vscode.commands.executeCommand).toHaveBeenCalledWith("vscode.executeDefinitionProvider", expect.objectContaining({ fsPath: "/workspace/src/index.ts" }), expect.objectContaining({ line: 4, character: 2 }));
        expect(pushToolResult).toHaveBeenCalledWith(expect.stringContaining("src/helper.ts:15:3"));
    });
    it("presents plan and switches mode only upon user approval", async () => {
        const handleModeSwitch = vi.fn().mockResolvedValue(undefined);
        const tool = new PresentPlanTool();
        const task = makeTask({
            providerRef: new WeakRef({
                getState: vi.fn().mockResolvedValue({ customModes: [] }),
                handleModeSwitch,
            }),
        });
        const pushToolResult = vi.fn();
        const callbacks = {
            askApproval: vi.fn().mockResolvedValue(true),
            handleError: vi.fn(),
            pushToolResult,
            toolCallId: "plan-1",
        };
        await tool.execute({ title: "Add caching", plan: "1. Add Redis client\n2. Test", target_mode: "code" }, task, callbacks);
        expect(handleModeSwitch).toHaveBeenCalledWith("code");
        expect(pushToolResult).toHaveBeenCalledWith(expect.stringContaining("approved"));
    });
    it("returns hover signatures and incoming call hierarchy with workspace filtering", async () => {
        const tool = new CodeNavigationTool();
        const task = makeTask();
        const pushToolResult = vi.fn();
        const callbacks = {
            askApproval: vi.fn().mockResolvedValue(true),
            handleError: vi.fn(),
            pushToolResult,
            toolCallId: "nav-2",
        };
        vi.mocked(vscode.commands.executeCommand).mockResolvedValueOnce([
            { contents: [{ language: "typescript", value: "function doAuth(id: string): Promise<boolean>" }] },
        ]);
        await tool.execute({ action: "hover", path: "src/auth.ts", line: 12, character: 10 }, task, callbacks);
        expect(pushToolResult).toHaveBeenLastCalledWith(expect.stringContaining("function doAuth"));
        vi.mocked(vscode.commands.executeCommand)
            .mockResolvedValueOnce([
            {
                name: "doAuth",
                kind: vscode.SymbolKind.Function,
                uri: vscode.Uri.file("/workspace/src/auth.ts"),
                selectionRange: new vscode.Range(11, 0, 11, 6),
            },
        ])
            .mockResolvedValueOnce([
            {
                from: {
                    name: "handleLogin",
                    kind: vscode.SymbolKind.Function,
                    uri: vscode.Uri.file("/workspace/src/login.ts"),
                    selectionRange: new vscode.Range(24, 2, 24, 13),
                },
            },
        ]);
        await tool.execute({ action: "incoming_calls", path: "src/auth.ts", line: 12, character: 10 }, task, callbacks);
        expect(pushToolResult).toHaveBeenLastCalledWith(expect.stringContaining("handleLogin"));
    });
});
//# sourceMappingURL=lspAndPlanTools.spec.js.map