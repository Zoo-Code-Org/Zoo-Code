import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { checkAutoApproval } from "..";
import { baseState } from "./fixtures";
describe("outside-workspace gate for commands and browser/web tools", () => {
    const originalWorkspaceFolders = vscode.workspace.workspaceFolders;
    const tempDirs = [];
    const makeTempDir = (prefix) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    };
    afterEach(() => {
        Object.defineProperty(vscode.workspace, "workspaceFolders", {
            value: originalWorkspaceFolders,
            configurable: true,
            writable: true,
        });
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
    const setWorkspaceFolders = (paths) => {
        Object.defineProperty(vscode.workspace, "workspaceFolders", {
            value: paths?.map((fsPath) => ({ uri: { fsPath } })),
            configurable: true,
            writable: true,
        });
    };
    it("asks for allowlisted commands when no project is open and alwaysAllowExecuteOutsideWorkspace is false", async () => {
        setWorkspaceFolders(undefined);
        const state = {
            ...baseState,
            alwaysAllowExecute: true,
            alwaysAllowExecuteOutsideWorkspace: false,
            allowedCommands: ["git status"],
        };
        expect(await checkAutoApproval({ state, ask: "command", text: "git status" })).toEqual({ decision: "ask" });
    });
    it("asks for DCG-allowed commands outside the workspace when alwaysAllowExecuteOutsideWorkspace is false", async () => {
        const workspaceDir = makeTempDir("zoo-gate-ws-");
        const subDir = path.join(workspaceDir, "sub");
        fs.mkdirSync(subDir, { recursive: true });
        const outsideDir = makeTempDir("zoo-gate-out-");
        setWorkspaceFolders([workspaceDir]);
        const state = {
            ...baseState,
            alwaysAllowExecute: true,
            alwaysAllowExecuteOutsideWorkspace: false,
            destructiveCommandGuardEnabled: true,
        };
        expect(await checkAutoApproval({
            state,
            cwd: outsideDir,
            ask: "command",
            text: "echo hi",
            dcgDecision: { decision: "allow" },
        })).toEqual({ decision: "ask" });
        expect(await checkAutoApproval({
            state,
            cwd: subDir,
            ask: "command",
            text: "echo hi",
            dcgDecision: { decision: "allow" },
        })).toEqual({ decision: "approve" });
    });
    it("still denies explicitly denied commands outside workspace even when alwaysAllowExecuteOutsideWorkspace is false", async () => {
        setWorkspaceFolders(undefined);
        const state = {
            ...baseState,
            alwaysAllowExecute: true,
            alwaysAllowExecuteOutsideWorkspace: false,
            allowedCommands: ["*"],
            deniedCommands: ["rm"],
        };
        expect(await checkAutoApproval({ state, ask: "command", text: "rm -rf /tmp/x" })).toEqual({
            decision: "deny",
            autoDeny: { kind: "denylist", command: "rm -rf /tmp/x", pattern: "rm" },
        });
    });
    it("approves commands outside workspace once alwaysAllowExecuteOutsideWorkspace is true", async () => {
        setWorkspaceFolders(undefined);
        const state = {
            ...baseState,
            alwaysAllowExecute: true,
            alwaysAllowExecuteOutsideWorkspace: true,
            allowedCommands: ["echo"],
        };
        expect(await checkAutoApproval({ state, cwd: "/outside/dir", ask: "command", text: "echo hi" })).toEqual({
            decision: "approve",
        });
    });
    it.each(["browserAction", "fetchUrl", "webSearch"])("asks for %s when no workspace folder is open and alwaysAllowBrowserOutsideWorkspace is false", async (toolName) => {
        setWorkspaceFolders([]);
        const text = JSON.stringify({ tool: toolName });
        expect(await checkAutoApproval({
            state: { ...baseState, alwaysAllowBrowser: true, alwaysAllowBrowserOutsideWorkspace: false },
            ask: "tool",
            text,
        })).toEqual({ decision: "ask" });
        expect(await checkAutoApproval({
            state: { ...baseState, alwaysAllowBrowser: true, alwaysAllowBrowserOutsideWorkspace: true },
            ask: "tool",
            text,
        })).toEqual({ decision: "approve" });
        const workspaceDir = makeTempDir("zoo-gate-browser-");
        setWorkspaceFolders([workspaceDir]);
        expect(await checkAutoApproval({
            state: { ...baseState, alwaysAllowBrowser: true, alwaysAllowBrowserOutsideWorkspace: false },
            ask: "tool",
            text,
        })).toEqual({ decision: "approve" });
    });
});
//# sourceMappingURL=outsideWorkspaceGate.spec.js.map