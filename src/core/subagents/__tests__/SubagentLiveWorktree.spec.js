import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
const execFileAsync = promisify(execFile);
const mockStreamTurn = vi.hoisted(() => vi.fn());
vi.mock("vscode", async (importOriginal) => {
    const actual = await importOriginal();
    class RelativePattern {
        base;
        pattern;
        constructor(base, pattern) {
            this.base = base;
            this.pattern = pattern;
        }
    }
    return {
        ...actual,
        RelativePattern,
        DiagnosticSeverity: actual.DiagnosticSeverity ?? { Error: 0, Warning: 1, Information: 2, Hint: 3 },
        languages: {
            ...actual.languages,
            getDiagnostics: vi.fn(() => []),
        },
        window: {
            ...actual.window,
            tabGroups: { all: [] },
            showTextDocument: vi.fn().mockResolvedValue(undefined),
        },
        workspace: {
            ...actual.workspace,
            openTextDocument: vi.fn().mockResolvedValue({ isDirty: false, save: vi.fn().mockResolvedValue(true) }),
        },
    };
});
vi.mock("../../../api", () => ({
    buildApiHandler: () => ({
        getModel: () => ({
            id: "mock-model",
            info: { contextWindow: 128000, supportsImages: false },
        }),
        createMessage: (...args) => mockStreamTurn(...args),
    }),
}));
vi.mock("../../../services/destructive-command-guard", () => ({
    ensureDcgInstalled: vi.fn().mockResolvedValue("/usr/local/bin/dcg"),
    runDcg: vi.fn().mockResolvedValue({ decision: "allow" }),
}));
import { clearSubagentSessionsForTask, discardSubagentWorktree, mergeSubagentWorktree, runParallelSubagents, } from "../SubagentManager";
import { NativeToolCallParser } from "../../assistant-message/NativeToolCallParser";
import { PresentPlanTool } from "../../tools/PresentPlanTool";
import { RenderWidgetTool } from "../../tools/RenderWidgetTool";
import { providerIdentifiers } from "@roo-code/types";
async function git(cwd, args) {
    const { stdout } = await execFileAsync("git", args, { cwd });
    return stdout.trim();
}
function makeFakeParentTask(repoDir, taskId) {
    const abortControllers = new Set();
    const provider = {
        getState: vi.fn().mockResolvedValue({
            customModes: [],
            experiments: { preventFocusDisruption: true },
            alwaysAllowWrite: true,
            alwaysAllowReadOnly: true,
            alwaysAllowSubtasks: true,
            autoApprovalEnabled: true,
            apiConfiguration: { apiProvider: providerIdentifiers.openaiNative },
        }),
        getMcpHub: vi.fn().mockReturnValue(undefined),
    };
    return {
        taskId,
        cwd: repoDir,
        abort: false,
        abandoned: false,
        apiConfiguration: { apiProvider: providerIdentifiers.openaiNative },
        providerRef: new WeakRef(provider),
        userInputContent: vi.fn(),
        registerSubagentAbortController: (c) => abortControllers.add(c),
        unregisterSubagentAbortController: (c) => abortControllers.delete(c),
    };
}
describe("Live Integration: Subagents + Git Worktree + Peer Board + Tool Streaming", () => {
    const tempDirs = [];
    const taskIdsToClean = [];
    beforeEach(() => {
        vi.clearAllMocks();
    });
    afterEach(async () => {
        for (const id of taskIdsToClean.splice(0)) {
            clearSubagentSessionsForTask(id);
        }
        for (const dir of tempDirs.splice(0)) {
            await fs.rm(dir, { recursive: true, force: true }).catch(() => { });
        }
    });
    it("runs 2 parallel subagents with real git worktree isolation, peer subagent_board, and merges cleanly", async () => {
        const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-e2e-repo-"));
        tempDirs.push(repoDir);
        await git(repoDir, ["init"]);
        await fs.writeFile(path.join(repoDir, "README.md"), "# Base Repo\n", "utf8");
        await git(repoDir, ["add", "README.md"]);
        await git(repoDir, ["-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "initial commit"]);
        const taskId = `e2e-task-${Date.now()}`;
        taskIdsToClean.push(taskId);
        const parentTask = makeFakeParentTask(repoDir, taskId);
        const turnCounters = new Map();
        mockStreamTurn.mockImplementation(async function* (_sys, _msgs, opts) {
            const n = (turnCounters.get(opts.taskId) ?? 0) + 1;
            turnCounters.set(opts.taskId, n);
            const isFirstWorker = opts.taskId.endsWith(turnCounters.keys().next().value?.split(":").pop() ?? "");
            // Identify worker by prompt role embedded in system prompt
            const isResearcher = _sys.includes('role: "Researcher"');
            if (isResearcher) {
                if (n === 1) {
                    yield {
                        type: "tool_call",
                        id: "tc-board-post",
                        name: "subagent_board",
                        arguments: JSON.stringify({ action: "post", note: "Target constant: MAGIC_PORT=9090" }),
                    };
                    return;
                }
                yield {
                    type: "tool_call",
                    id: "tc-done-r",
                    name: "attempt_completion",
                    arguments: JSON.stringify({ result: "Shared MAGIC_PORT on sibling board." }),
                };
                return;
            }
            void isFirstWorker;
            // Writer worker: first read board (waiting a tiny bit if needed), then write file, then finish
            if (n === 1) {
                await new Promise((r) => setTimeout(r, 80));
                yield {
                    type: "tool_call",
                    id: "tc-board-read",
                    name: "subagent_board",
                    arguments: JSON.stringify({ action: "read", note: null }),
                };
                return;
            }
            if (n === 2) {
                yield {
                    type: "tool_call",
                    id: "tc-write",
                    name: "write_to_file",
                    arguments: JSON.stringify({
                        path: "generated-config.txt",
                        content: "PORT=9090\n",
                    }),
                };
                return;
            }
            yield {
                type: "tool_call",
                id: "tc-done-w",
                name: "attempt_completion",
                arguments: JSON.stringify({ result: "Created generated-config.txt inside worktree." }),
            };
        });
        const states = await runParallelSubagents({
            briefs: [
                { role: "Researcher", prompt: "Post findings to board", access: "read_only" },
                {
                    role: "Writer",
                    prompt: "Read board and write generated-config.txt",
                    access: "write",
                    workspace: "worktree",
                },
            ],
            parentTask,
            maxTurns: 5,
        });
        expect(states).toHaveLength(2);
        const researcher = states.find((s) => s.role === "Researcher");
        const writer = states.find((s) => s.role === "Writer");
        expect(researcher.error).toBeUndefined();
        expect(writer.error).toBeUndefined();
        expect(researcher.status).toBe("completed");
        expect(writer.status).toBe("completed");
        expect({
            workspace: writer.workspace,
            worktreePath: writer.worktreePath,
            branch: writer.branch,
            summary: writer.summary,
            changedFiles: writer.changedFiles,
        }).toMatchObject({ workspace: "worktree" });
        expect(writer.worktreePath).toBeTruthy();
        expect(writer.branch).toMatch(/^zoo\/subagent-/);
        expect(writer.changedFiles?.some((f) => f.includes("generated-config.txt"))).toBe(true);
        // Main repo must NOT yet have the isolated file before Merge
        await expect(fs.access(path.join(repoDir, "generated-config.txt"))).rejects.toThrow();
        // Merge cleanly using fallback git author
        const merged = await mergeSubagentWorktree({ parentTaskId: taskId, subagentId: writer.id });
        expect(merged.ok).toBe(true);
        expect(merged.state?.worktreeResolution).toBe("merged");
        const contentAfterMerge = await fs.readFile(path.join(repoDir, "generated-config.txt"), "utf8");
        expect(contentAfterMerge).toBe("PORT=9090\n");
        // Temporary worktree folder must be deleted after merge
        if (writer.worktreePath) {
            await expect(fs.access(writer.worktreePath)).rejects.toThrow();
        }
    });
    it("aborts merge cleanly without corrupting main repo when worktree conflicts with main branch", async () => {
        const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-e2e-conflict-"));
        tempDirs.push(repoDir);
        await git(repoDir, ["init"]);
        await fs.writeFile(path.join(repoDir, "shared.txt"), "line1\n", "utf8");
        await git(repoDir, ["add", "shared.txt"]);
        await git(repoDir, ["-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "init"]);
        const taskId = `e2e-conflict-${Date.now()}`;
        taskIdsToClean.push(taskId);
        const parentTask = makeFakeParentTask(repoDir, taskId);
        let callCount = 0;
        mockStreamTurn.mockImplementation(async function* () {
            callCount++;
            if (callCount === 1) {
                yield {
                    type: "tool_call",
                    id: "tc-conflict-write",
                    name: "write_to_file",
                    arguments: JSON.stringify({ path: "shared.txt", content: "from-subagent\n" }),
                };
                return;
            }
            yield {
                type: "tool_call",
                id: "tc-done-c",
                name: "attempt_completion",
                arguments: JSON.stringify({ result: "Updated shared.txt" }),
            };
        });
        const [writer] = await runParallelSubagents({
            briefs: [{ role: "Conflict Writer", prompt: "Edit shared.txt", access: "write", workspace: "worktree" }],
            parentTask,
        });
        expect(writer.status).toBe("completed");
        // Modify the same file on main branch to force a merge conflict
        await fs.writeFile(path.join(repoDir, "shared.txt"), "from-main-branch\n", "utf8");
        await git(repoDir, ["add", "shared.txt"]);
        await git(repoDir, ["-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "main edit"]);
        const failedMerge = await mergeSubagentWorktree({ parentTaskId: taskId, subagentId: writer.id });
        expect(failedMerge.ok).toBe(false);
        expect(failedMerge.message).toMatch(/aborted cleanly/i);
        // Main branch must stay clean with its original content (no conflict markers!)
        expect(await fs.readFile(path.join(repoDir, "shared.txt"), "utf8")).toBe("from-main-branch\n");
        expect(await git(repoDir, ["status", "--porcelain"])).toBe("");
        // Discarding cleans up the remaining conflict worktree
        const discarded = await discardSubagentWorktree({ parentTaskId: taskId, subagentId: writer.id });
        expect(discarded.ok).toBe(true);
    });
    it("streams partial nativeArgs cleanly for present_plan and render_widget via NativeToolCallParser", async () => {
        const scope = NativeToolCallParser.createScope();
        const planKey = NativeToolCallParser.makeStreamingKey("call-plan-1", "present_plan");
        NativeToolCallParser.startStreamingToolCall("call-plan-1", "present_plan", scope);
        const partialPlanUse = NativeToolCallParser.processStreamingChunk(planKey, '{"title":"Live Plan","plan":"1. Step one', scope);
        expect(partialPlanUse).toBeTruthy();
        const askMock = vi.fn().mockResolvedValue({ response: "yesButtonClicked" });
        const mockTask = { ask: askMock };
        const planTool = new PresentPlanTool();
        if (partialPlanUse && partialPlanUse.type === "tool_use") {
            await planTool.handlePartial(mockTask, partialPlanUse);
        }
        expect(askMock).toHaveBeenCalledWith("tool", expect.stringContaining('"planTitle":"Live Plan"'), true);
        const widgetKey = NativeToolCallParser.makeStreamingKey("call-w-1", "render_widget");
        NativeToolCallParser.startStreamingToolCall("call-w-1", "render_widget", scope);
        const partialWidgetUse = NativeToolCallParser.processStreamingChunk(widgetKey, '{"title":"Latency Chart","html":"<div>chart</div>","height":280', scope);
        const widgetTool = new RenderWidgetTool();
        if (partialWidgetUse && partialWidgetUse.type === "tool_use") {
            await widgetTool.handlePartial(mockTask, partialWidgetUse);
        }
        expect(askMock).toHaveBeenLastCalledWith("tool", expect.stringContaining('"planTitle":"Latency Chart"'), true);
        NativeToolCallParser.clearAllStreamingToolCalls(scope);
    });
});
//# sourceMappingURL=SubagentLiveWorktree.spec.js.map